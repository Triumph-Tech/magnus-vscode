/**
 * Undo Last Push in VS Code.
 *
 * Each write Magnus makes to the server, from a push, a save in Direct mode,
 * or the `magnus` command in Direct mode, leaves an undo record in the shared
 * folder. This file shows those records as the Recently Pushed group at the
 * bottom of the Pending view, offers Undo right after a write, in the Servers
 * list and in the Command Palette, and puts an earlier version back. The
 * rules live in `core/undoHistory.ts` and `core/undoWrite.ts`.
 */

import * as vscode from "vscode";
import { watch as watchFolder, FSWatcher } from "fs";
import { Api, AuthenticationError } from "../api";
import { BatchUndoOutcome, batchUndoHasProblems, batchUndoMessage } from "../core/batchPending";
import { cloudUriForContentUrl } from "../core/itemUris";
import { PendingStore } from "../core/pendingStore";
import { PlaceChoice } from "../core/pendingPlaces";
import {
    alreadyUndoneMessage, beforeAfterTitle, changedSinceDetail, changedSinceQuestion, latestUndoable, notSignedInUndoMessage, nothingToUndoMessage,
    previousBytes, recentRows, recentRowText, serverNowEarlierTitle, undoFailedMessage, undoFileName, undoneMessage, undoQuery, undoRefFrom, UndoRecord,
    UndoSide, undoSideFrom, undoSidePath, undoStoredDifferentlyMessage, writtenBytes
} from "../core/undoHistory";
import { undoWrite, writeAndRemember } from "../core/undoWrite";
import { MagnusTreeDataProvider } from "../magnusTreeDataProvider";

export const UNDO_SCHEME = "magnus-undo";
/** How long the Undo item stays in the status bar after a write. */
/** How often "5 minutes ago" is brought up to date while the list is not empty. */
const AGE_REFRESH_MS = 60000;
/** The marker on a Servers list row whose file has a write to undo. */
const HAS_UNDO_MARKER = "hasUndo_";
/** Set while this window remembers a Push All that can be undone, for the Command Palette. */
const BATCH_CONTEXT = "magnus:canUndoBatch";

/** The writes of one Push All, by the undo record each left. */
export type UndoBatch = { refs: { serverUrl: string; id: string }[] };

/** The Recently Pushed group in the Pending view. */
export type RecentGroupNode = { kind: "recentGroup" };
/** One write in the Recently Pushed group. */
export type RecentNode = { kind: "recentWrite"; record: UndoRecord; undone?: boolean };

/** What Undo needs to know from the pending changes around it. */
export type RecentWritesHost = {
    /** Whether a pending change is waiting for this file. */
    hasPending(serverUrl: string, contentUrl: string): boolean;
    /** The cloud file a review document belongs to, if it is one. */
    fileForReview(uri: vscode.Uri): vscode.Uri | undefined;
    /** Told after Undo wrote a file, so a backup can follow and an open review can look again. */
    didWrite(serverUrl: string, contentUrl: string): void;
    /** A brief note in the status bar. */
    flash(text: string): void;
};

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function hostOf(serverUrl: string): string {
    return serverUrl.replace(/^[a-z]+:\/\//i, "");
}

function cloudFile(record: UndoRecord): vscode.Uri | null {
    const cloud = cloudUriForContentUrl(record.contentUrl);

    return cloud ? vscode.Uri.parse(cloud, true) : null;
}

function isCloudUri(uri: vscode.Uri): boolean {
    return uri.scheme === "ttmagnus" || uri.scheme === "ttmagnuss";
}

function sideUri(side: UndoSide, record: UndoRecord): vscode.Uri {
    return vscode.Uri.from({ scheme: UNDO_SCHEME, path: undoSidePath(side, undoFileName(record)), query: undoQuery(record) });
}

export class RecentWrites implements vscode.TextDocumentContentProvider {
    private readonly api: Api;
    private readonly tree: MagnusTreeDataProvider;
    private readonly store: PendingStore;
    private readonly host: RecentWritesHost;

    /** Newest first. */
    private records: UndoRecord[] = [];
    /** Cloud file URIs, as strings, that have a write to undo. */
    private undoable = new Set<string>();
    private watcher: FSWatcher | undefined;
    private reloadTimer: NodeJS.Timeout | undefined;
    private ageTimer: NodeJS.Timeout | undefined;

    /** The record the Undo item in the status bar puts back. */
    private offered: UndoRecord | undefined;
    /** The latest Push All in this window, until it is undone. */
    private lastBatch: UndoBatch | undefined;

    private readonly changed = new vscode.EventEmitter<void>();
    /** Fired when the Recently Pushed group needs drawing again. */
    public readonly onDidChangeRecords = this.changed.event;
    private readonly sideChanged = new vscode.EventEmitter<vscode.Uri>();
    public readonly onDidChange = this.sideChanged.event;

    public constructor(api: Api, tree: MagnusTreeDataProvider, store: PendingStore, host: RecentWritesHost) {
        this.api = api;
        this.tree = tree;
        this.store = store;
        this.host = host;
    }

    public start(context: vscode.ExtensionContext): void {
        context.subscriptions.push(
            this.changed,
            this.sideChanged,
            this.tree.addContextMarkers(node => this.undoable.has(node.resource.toString()) ? HAS_UNDO_MARKER : ""),
            vscode.workspace.registerTextDocumentContentProvider(UNDO_SCHEME, this),
            vscode.commands.registerCommand("magnus.pending.undoLastPush", (target?: { resource?: vscode.Uri } | vscode.Uri) => this.undoLastPushCommand(target)),
            vscode.commands.registerCommand("magnus.pending.undo", (target?: RecentNode | { serverUrl: string; id: string }) => this.undoCommand(target)),
            vscode.commands.registerCommand("magnus.pending.redo", (target?: RecentNode | { serverUrl: string; id: string }) => this.undoCommand(target)),
            vscode.commands.registerCommand("magnus.pending.undoBatch", (batch?: UndoBatch) => this.undoBatchCommand(batch)),
            vscode.commands.registerCommand("magnus.pending.forgetRecent", (node?: RecentNode, selected?: unknown[]) => this.forgetCommand(node, selected)),
            vscode.commands.registerCommand("magnus.pending.openRecentDiff", (node?: RecentNode) => this.openBeforeAfter(node)),
            vscode.window.onDidChangeActiveTextEditor(() => this.updateActiveFile()),
            vscode.window.onDidChangeWindowState(state => {
                if (state.focused) {
                    this.scheduleReload();
                }
            }),
            { dispose: () => this.stop() }
        );

        this.startWatching();
        this.ageTimer = setInterval(() => {
            if (this.records.length > 0) {
                this.changed.fire();
            }
        }, AGE_REFRESH_MS);
        this.reload().catch(error => console.error("Magnus: could not read the recent writes", error));
    }

    private stop(): void {
        this.watcher?.close();
        this.watcher = undefined;
        for (const timer of [this.reloadTimer]) {
            if (timer) {
                clearTimeout(timer);
            }
        }
        if (this.ageTimer) {
            clearInterval(this.ageTimer);
        }
    }

    // #region Reading the records

    private startWatching(): void {
        try {
            this.watcher = watchFolder(this.store.undoDir, () => this.scheduleReload());
            this.watcher.on("error", () => undefined);
        }
        catch (error) {
            console.error(`Magnus: could not watch ${this.store.undoDir}`, error);
        }
    }

    public scheduleReload(): void {
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
        }

        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = undefined;
            this.reload().catch(error => console.error("Magnus: could not read the recent writes", error));
        }, 200);
    }

    /** Read the records again and repaint everything that shows them. */
    public async reload(): Promise<void> {
        const records = await this.store.listUndo();
        const undoable = new Set<string>();

        for (const record of records) {
            const file = cloudFile(record);

            if (file) {
                undoable.add(file.toString());
            }
        }

        const before = this.undoable;

        this.records = records;
        this.undoable = undoable;

        // Only the Servers list rows whose Undo Last Push changed are drawn again.
        for (const key of new Set([...before, ...undoable])) {
            if (before.has(key) !== undoable.has(key)) {
                try {
                    this.tree.repaintResource(vscode.Uri.parse(key, true));
                }
                catch (error) {
                    console.error("Magnus: could not repaint a row in the Servers list", error);
                }
            }
        }

        if (this.offered && !records.some(r => r.id === this.offered?.id)) {
            this.clearOffer();
        }

        this.changed.fire();
        await this.updateActiveFile();
    }

    public get count(): number {
        return this.records.length;
    }

    // #endregion

    // #region The Recently Pushed group

    public groupNode(): RecentGroupNode | undefined {
        return this.records.length > 0 ? { kind: "recentGroup" } : undefined;
    }

    public children(): RecentNode[] {
        return recentRows(this.records).map(row => ({ kind: "recentWrite", record: row.record, undone: row.undone }));
    }

    public groupItem(): vscode.TreeItem {
        const item = new vscode.TreeItem("Recently Pushed", vscode.TreeItemCollapsibleState.Expanded);

        item.iconPath = new vscode.ThemeIcon("history");
        item.contextValue = "recentGroup";
        item.tooltip = "Files Magnus wrote to the server lately. Click a file to see what changed, or Undo to put back the version from before. A file you undid says so, and Redo makes your change live again.";

        return item;
    }

    public rowItem(node: RecentNode): vscode.TreeItem {
        const manyServers = new Set(this.records.map(r => r.serverUrl)).size > 1;
        const text = recentRowText(node.record, new Date(), manyServers, node.undone === true);
        const item = new vscode.TreeItem(text.label, vscode.TreeItemCollapsibleState.None);

        item.description = text.description;
        item.tooltip = text.tooltip;
        // An undone row offers Redo in place of Undo.
        item.contextValue = node.undone ? "recentWriteUndone" : "recentWrite";
        item.command = { command: "magnus.pending.openRecentDiff", title: "See What Changed", arguments: [node] };

        return item;
    }

    // #endregion

    // #region The sides of a comparison

    private async recordFor(ref: { serverUrl: string; id: string }): Promise<UndoRecord | null> {
        return this.records.find(r => r.id === ref.id) ?? await this.store.readUndo(ref.serverUrl, ref.id);
    }

    public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const ref = undoRefFrom(uri.query);
        const side = undoSideFrom(uri.path);
        const record = ref ? await this.recordFor(ref) : null;

        if (!record || !side) {
            return "";
        }
        if (side === "now") {
            return Buffer.from(await this.api.getFileContent(record.contentUrl)).toString("utf8");
        }

        return Buffer.from(side === "after" ? writtenBytes(record) : previousBytes(record)).toString("utf8");
    }

    private async openBeforeAfter(node?: RecentNode): Promise<void> {
        if (!node || node.kind !== "recentWrite") {
            return;
        }

        await vscode.commands.executeCommand("vscode.diff", sideUri("before", node.record), sideUri("after", node.record), beforeAfterTitle(undoFileName(node.record)), { preview: true });
    }

    /** Close every tab that compares this record's versions. */
    private async closeComparisons(id: string): Promise<void> {
        const tabGroups = (vscode.window as { tabGroups?: vscode.TabGroups }).tabGroups;

        if (!tabGroups) {
            return;
        }

        const ours = (uri: vscode.Uri): boolean => uri.scheme === UNDO_SCHEME && undoRefFrom(uri.query)?.id === id;
        const tabs = tabGroups.all.flatMap(group => group.tabs).filter(tab => {
            const input = tab.input;

            if (input instanceof vscode.TabInputTextDiff) {
                return ours(input.original) || ours(input.modified);
            }

            return input instanceof vscode.TabInputText && ours(input.uri);
        });

        if (tabs.length > 0) {
            await tabGroups.close(tabs, true);
        }
    }

    // #endregion

    // #region Writing in Direct mode

    /**
     * A save in Direct mode: write it to the server, keep what it replaced,
     * and offer Undo. A failed write throws, so the editor keeps the file
     * unsaved, as before.
     */
    public async writeDirect(serverUrl: string, contentUrl: string, content: Uint8Array, place: PlaceChoice): Promise<void> {
        const record = await writeAndRemember({
            serverUrl,
            contentUrl,
            displayPath: place.displayPath,
            displayPathKnown: place.displayPathKnown,
            source: "direct save",
            content
        }, {
            store: this.store,
            read: url => this.api.getFileContent(url),
            write: (url, bytes) => this.api.updateFileContent(url, bytes),
            now: () => new Date(),
            log: error => console.error("Magnus: could not remember a save for Undo", error)
        });

        if (record) {
            this.scheduleReload();
        }
    }

    // #endregion

    // #region After a write

    /**
     * Right after a Push All: the batch is remembered, so "Undo the Last Push
     * All" can put back every file it wrote, until a newer Push All replaces it.
     */
    public rememberBatch(records: UndoRecord[]): void {
        this.lastBatch = { refs: records.map(record => ({ serverUrl: record.serverUrl, id: record.id })) };
        vscode.commands.executeCommand("setContext", BATCH_CONTEXT, true).then(undefined, () => undefined);
    }

    /** Kept for callers: nothing lingers in the status bar any more. */
    public clearOffer(): void {
        this.offered = undefined;
    }

    // #endregion

    // #region Commands

    /** The open file can be undone: its editor's right-click menu offers it. */
    private async updateActiveFile(): Promise<void> {
        const file = this.fileFor(vscode.window.activeTextEditor?.document.uri);

        await vscode.commands.executeCommand("setContext", "magnus:activeFileHasUndo", file !== undefined && this.undoable.has(file.toString()));
    }

    /** The cloud file behind a URI: the file itself, a review of it, or a comparison of its versions. */
    private fileFor(uri: vscode.Uri | undefined): vscode.Uri | undefined {
        if (!uri) {
            return undefined;
        }
        if (isCloudUri(uri)) {
            return uri;
        }
        if (uri.scheme === UNDO_SCHEME) {
            const ref = undoRefFrom(uri.query);
            const record = ref ? this.records.find(r => r.id === ref.id) : undefined;

            return record ? cloudFile(record) ?? undefined : undefined;
        }

        return this.host.fileForReview(uri);
    }

    /**
     * "Undo Last Push" for one file: from the Servers list, the editor's
     * right-click menu, or the Command Palette for the file in focus.
     */
    private async undoLastPushCommand(target?: { resource?: vscode.Uri } | vscode.Uri): Promise<void> {
        const given = target instanceof vscode.Uri ? target : target?.resource instanceof vscode.Uri ? target.resource : undefined;
        const uri = given ?? vscode.window.activeTextEditor?.document.uri;
        const file = this.fileFor(uri);

        if (!file) {
            this.host.flash("Magnus: open a file from the Servers list first.");
            return;
        }

        try {
            await this.reload();
        }
        catch (error) {
            console.error("Magnus: could not read the recent writes", error);
        }

        const record = this.records.find(r => cloudFile(r)?.toString() === file.toString());
        const latest = record ? latestUndoable(this.records, record.serverUrl, record.contentUrl) : undefined;

        if (!latest) {
            this.host.flash(nothingToUndoMessage(file.path.substring(file.path.lastIndexOf("/") + 1) || "this file"));
            return;
        }

        await this.undo(latest);
    }

    private async undoCommand(target?: RecentNode | { serverUrl: string; id: string }): Promise<void> {
        if (!target) {
            return;
        }

        const record = "kind" in target ? target.record : await this.recordFor(target);

        if (!record) {
            this.clearOffer();
            this.host.flash("Magnus: that write is no longer in the Recently Pushed list, so there is nothing to undo.");
            return;
        }

        await this.undo(record);
    }

    /** Undo every write of a Push All: the one offered in the status bar, or the latest. */
    private async undoBatchCommand(given?: UndoBatch): Promise<void> {
        const batch = given && Array.isArray(given.refs) ? given : this.lastBatch;

        this.clearOffer();

        if (!batch || batch.refs.length === 0) {
            this.host.flash("Magnus: there is no Push All to undo.");
            return;
        }

        if (batch === this.lastBatch || batch.refs.every(ref => this.lastBatch?.refs.some(each => each.id === ref.id))) {
            this.lastBatch = undefined;
            await vscode.commands.executeCommand("setContext", BATCH_CONTEXT, false);
        }

        const outcome = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: "Magnus: undoing" },
            async progress => this.undoMany(batch, (index, total) => progress.report({ message: `${index + 1} of ${total}` }))
        );

        await this.reload();

        if (batchUndoHasProblems(outcome)) {
            vscode.window.showWarningMessage(batchUndoMessage(outcome));
        }

    }

    /**
     * Put back each write of a batch through the normal undo path. A file
     * that changed on the server since is left as it is, without asking, and
     * counted. A failure stops the rest, as a failed push stops a batch.
     */
    private async undoMany(batch: UndoBatch, onStart: (index: number, total: number) => void): Promise<BatchUndoOutcome> {
        const outcome: BatchUndoOutcome = { undone: 0, alreadyBack: 0, changedSince: 0, gone: 0, storedDifferently: 0, failed: null, notTried: 0 };
        const total = batch.refs.length;

        for (let index = 0; index < total; index++) {
            const ref = batch.refs[index];

            onStart(index, total);

            const record = await this.store.readUndo(ref.serverUrl, ref.id);

            if (!record) {
                outcome.gone++;
                continue;
            }

            let result;

            try {
                result = await undoWrite(record, {
                    store: this.store,
                    read: url => this.api.getFileContent(url),
                    write: (url, bytes) => this.api.updateFileContent(url, bytes),
                    confirmChanged: async () => false,
                    now: () => new Date(),
                    log: error => console.error("Magnus: could not keep the record of an undo", error)
                });
            }
            catch (error) {
                outcome.failed = {
                    name: undoFileName(record),
                    reason: error instanceof AuthenticationError ? `Magnus is not signed in to ${hostOf(record.serverUrl)}` : errorText(error)
                };
                outcome.notTried = total - index - 1;
                break;
            }

            if (result.kind === "declined") {
                outcome.changedSince++;
                continue;
            }
            if (result.kind === "already-undone") {
                outcome.alreadyBack++;
                continue;
            }

            outcome.undone++;
            if (result.storedDifferently) {
                outcome.storedDifferently++;
            }

            try {
                await this.closeComparisons(record.id);

                const file = cloudFile(record);

                if (file) {
                    this.tree.notifyFileChanged(file);
                }
            }
            catch (error) {
                console.error("Magnus: could not tidy up after an undo", error);
            }

            this.host.didWrite(record.serverUrl, record.contentUrl);
        }

        return outcome;
    }

    private async forgetCommand(node?: RecentNode, selected?: unknown[]): Promise<void> {
        const picked = Array.isArray(selected) && selected.length > 0 ? selected : node ? [node] : [];
        const records = picked
            .filter((each): each is RecentNode => !!each && typeof each === "object" && (each as RecentNode).kind === "recentWrite")
            .map(each => each.record);

        // A row stands for every remembered write of its file.
        for (const record of records) {
            for (const each of this.records.filter(r => r.serverUrl === record.serverUrl && r.contentUrl === record.contentUrl)) {
                await this.store.removeUndo(each.serverUrl, each.id);
            }
        }

        await this.reload();
    }

    // #endregion

    // #region Putting an earlier version back

    private async undo(stored: UndoRecord): Promise<void> {
        // Read again: another window may have undone it meanwhile.
        const record = await this.store.readUndo(stored.serverUrl, stored.id);
        const name = undoFileName(stored);
        // Undoing a file that stands undone makes the change live again.
        const redo = recentRows(this.records).some(row => row.record.id === stored.id && row.undone);

        if (this.offered?.id === stored.id) {
            this.clearOffer();
        }

        if (!record) {
            await this.reload();
            this.host.flash(nothingToUndoMessage(name));
            return;
        }

        const pendingWaiting = this.host.hasPending(record.serverUrl, record.contentUrl);
        let result;

        try {
            result = await undoWrite(record, {
                store: this.store,
                read: url => this.api.getFileContent(url),
                write: (url, bytes) => this.api.updateFileContent(url, bytes),
                confirmChanged: changed => this.confirmChanged(changed, pendingWaiting),
                now: () => new Date(),
                log: error => console.error("Magnus: could not keep the record of an undo", error)
            });
        }
        catch (error) {
            if (error instanceof AuthenticationError) {
                vscode.window.showWarningMessage(notSignedInUndoMessage(hostOf(record.serverUrl)));
            }
            else {
                vscode.window.showErrorMessage(undoFailedMessage(name, errorText(error)));
            }
            return;
        }

        if (result.kind === "declined") {
            return;
        }

        await this.reload();

        if (result.kind === "already-undone") {
            this.host.flash(alreadyUndoneMessage(name));
            return;
        }

        await this.closeComparisons(record.id);

        const file = cloudFile(record);

        if (file) {
            this.tree.notifyFileChanged(file);
        }

        this.host.didWrite(record.serverUrl, record.contentUrl);
        // The row now reads "undone", or shows Undo again: that is the confirmation.
        // A pending change still waiting for the file is worth a word.
        if (!redo && pendingWaiting) {
            this.host.flash(undoneMessage(name, pendingWaiting));
        }

        if (result.storedDifferently) {
            vscode.window.showWarningMessage(undoStoredDifferentlyMessage(name));
        }
    }

    /**
     * The file changed on the server since that write. Show what is there
     * now beside the version that would be put back, and ask. Leaving it is
     * the first choice, so it is the one Enter takes.
     */
    private async confirmChanged(record: UndoRecord, pendingWaiting: boolean): Promise<boolean> {
        const name = undoFileName(record);
        const now = sideUri("now", record);

        try {
            this.sideChanged.fire(now);
            await vscode.commands.executeCommand("vscode.diff", now, sideUri("earlier", record), serverNowEarlierTitle(name), { preview: true });
        }
        catch (error) {
            console.error("Magnus: could not open the comparison", error);
        }

        const leave: vscode.MessageItem = { title: "Leave It" };
        const putBack: vscode.MessageItem = { title: "Put It Back Anyway" };
        const choice = await vscode.window.showWarningMessage(
            changedSinceQuestion(name),
            { modal: true, detail: changedSinceDetail(pendingWaiting) },
            leave,
            putBack
        );

        return choice === putBack;
    }

    // #endregion
}
