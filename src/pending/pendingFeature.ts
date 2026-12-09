/**
 * Pending changes in VS Code.
 *
 * A pending change is new content for one server file that waits on this
 * computer. The `magnus` command writes them into a shared folder; this file
 * shows them, opens the diff, and is the only place a pending change can be
 * pushed. The rules themselves live in `core/pendingDecisions.ts`.
 */

import * as vscode from "vscode";
import { promises as fs, watch as watchFolder, FSWatcher } from "fs";
import { execFile } from "child_process";
import { homedir } from "os";
import { dirname, join } from "path";
import { Api, onSessionEstablished } from "../api";
import {
    BatchOutcome, BatchScope, ConfirmText, batchHasProblems, batchProblemMessage,     discardAllConfirm, liveCount, planBatch, pushAllConfirm, runBatch, serverDisplayName
} from "../core/batchPending";
import { cloudUriForContentUrl, fileNameForContentUrl, normalizeServer } from "../core/itemUris";
import {
    baseBytes, classifyPush, fingerprint, PendingRecord, proposedBytes, ServerMode
} from "../core/pendingDecisions";
import {
    arrangePending, choosePlace, hasKnownPlace, MarkPlan, notFoundInServersMessage, pendingInsideTooltip, PlaceChoice, placeKey, planPendingMarks,
    planPlaceRepair, serverBadge, shownPlace, unknownPlaceMessage
} from "../core/pendingPlaces";
import { PendingStore } from "../core/pendingStore";
import { pushPending } from "../core/pushPending";
import { UndoRecord } from "../core/undoHistory";
import {
    alreadyLiveMessage, directServersTooltip, modeStatusText, modeStatusTooltip, pendingViewBadge,     reviewIdFrom, reviewPath, reviewQuery, ReviewSide, reviewTitle, serverChangesTitle, shortcutText, showFileAfterTidyUp, staleMessage
} from "../core/reviewFlow";
import { agentSetupText, mcpLaunch } from "../core/mcpSetup";
import { candidateProfiles, commandShims, planShellSetup } from "../core/shellSetup";
import { stagedContent, stageSave } from "../core/stagedEditing";
import { LearnedLocation, LocationMemory, locationKey, lookupLocation, mergeLocations } from "../core/treeLocations";
import { MagnusTreeDataProvider } from "../magnusTreeDataProvider";
import { RecentGroupNode, RecentNode, RecentWrites } from "./recentWrites";

const PENDING_SCHEME = "magnus-pending";
const LIVE_SCHEME = "magnus-live";
const BASE_SCHEME = "magnus-base";
const REVIEW_SCHEMES: Record<ReviewSide, string> = { pending: PENDING_SCHEME, live: LIVE_SCHEME, base: BASE_SCHEME };
const VIEW_ID = "magnus-pending";
/** The id of the MCP server definition provider, as `contributes.mcpServerDefinitionProviders` names it. */
const MCP_PROVIDER_ID = "magnus";
const STATUS_MESSAGE_MS = 4000;
/** How long newly learned places wait before they are written, so a burst of tree loads is one write. */
const LOCATION_SAVE_DELAY_MS = 5000;
/** How long the Servers list marks wait after a row opens or closes, so a burst of rows is one repaint. */
const MARKS_DELAY_MS = 50;

type ServerNode = { kind: "server"; serverUrl: string; mode: ServerMode; count: number };
/** The changes for one app or theme on a server, such as "Mobile Apps › Sandbox - Jay". */
type GroupNode = { kind: "group"; serverUrl: string; key: string; label: string; ids: string[] };
/** One pending change. `label` is the rest of its path below its group, when it has one. */
type ChangeNode = { kind: "change"; record: PendingRecord; label?: string };
/** What the Pending view shows: pending changes, then the Recently Pushed group below them. */
type PendingNode = ServerNode | GroupNode | ChangeNode | RecentGroupNode | RecentNode;

/** Whether a node is a pending change or holds some, as opposed to the Recently Pushed group. */
function isPendingNode(node: unknown): node is ServerNode | GroupNode | ChangeNode {
    const kind = node && typeof node === "object" ? (node as { kind?: unknown }).kind : undefined;

    return kind === "server" || kind === "group" || kind === "change";
}

/** A brief note in the status bar, for something that simply worked. Never in the way. */
function flash(text: string): void {
    try {
        vscode.window.setStatusBarMessage(text, STATUS_MESSAGE_MS);
    }
    catch (error) {
        console.error("Magnus: could not show a status bar message", error);
    }
}

function hostOf(serverUrl: string): string {
    return serverUrl.replace(/^[a-z]+:\/\//i, "");
}

function describeAge(iso: string, now: Date): string {
    const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60000));

    if (minutes < 1) {
        return "just now";
    }
    if (minutes < 60) {
        return `${minutes} min ago`;
    }
    if (minutes < 60 * 24) {
        return `${Math.round(minutes / 60)} hr ago`;
    }

    return `${Math.round(minutes / (60 * 24))} days ago`;
}

function splitDisplay(displayPath: string): { name: string; folder: string } {
    const cut = displayPath.lastIndexOf("/");

    return { name: displayPath.substring(cut + 1), folder: displayPath.substring(0, cut) };
}

/**
 * One side of a review. The path reads as words in breadcrumbs, such as
 * "Your pending change/content.lava", and the record id rides in the query.
 */
function reviewUri(side: ReviewSide, record: PendingRecord): vscode.Uri {
    return vscode.Uri.from({
        scheme: REVIEW_SCHEMES[side],
        path: reviewPath(side, fileNameForContentUrl(record.contentUrl)),
        query: reviewQuery(record.id)
    });
}

/** The editable right-hand side of the diff: the proposed content of one record. */
function pendingUri(record: PendingRecord): vscode.Uri {
    return reviewUri("pending", record);
}

/** The read-only left-hand side of the diff: what the server has right now. */
function liveSideUri(record: PendingRecord): vscode.Uri {
    return reviewUri("live", record);
}

/** What the server had when the change was first made. Read only. */
function baseSideUri(record: PendingRecord): vscode.Uri {
    return reviewUri("base", record);
}

function isReviewUri(uri: vscode.Uri): boolean {
    return uri.scheme === PENDING_SCHEME || uri.scheme === LIVE_SCHEME || uri.scheme === BASE_SCHEME;
}

function nameOf(record: PendingRecord): string {
    return fileNameForContentUrl(record.contentUrl);
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function serverOfCloudUri(uri: vscode.Uri): string {
    return `${uri.scheme === "ttmagnuss" ? "https" : "http"}://${uri.authority}`;
}

function idFromReviewUri(uri: vscode.Uri): string {
    return reviewIdFrom(uri.path, uri.query);
}

function liveUri(record: PendingRecord): vscode.Uri | null {
    const cloud = cloudUriForContentUrl(record.contentUrl);

    return cloud ? vscode.Uri.parse(cloud, true) : null;
}

class PendingFeature implements vscode.TreeDataProvider<PendingNode>, vscode.FileSystemProvider, vscode.FileDecorationProvider, vscode.CodeLensProvider, vscode.TextDocumentContentProvider {
    private readonly context: vscode.ExtensionContext;
    private readonly api: Api;
    private readonly tree: MagnusTreeDataProvider;
    private readonly store: PendingStore;

    private records: PendingRecord[] = [];
    /** Ids of pending changes whose server copy moved since they were made. In memory only. */
    private stale = new Set<string>();
    private modes = new Map<string, ServerMode>();
    /** Where the Servers list shows each pending change's mark, for the rows open right now. */
    private marks: MarkPlan = { serverCounts: new Map(), dots: new Map() };
    private marksTimer: NodeJS.Timeout | undefined;
    private watchers: FSWatcher[] = [];
    private refreshTimer: NodeJS.Timeout | undefined;
    private treeView: vscode.TreeView<PendingNode> | undefined;
    private statusItem: vscode.StatusBarItem;
    /** Where files sit in the Servers list, learned from the tree and kept between sessions. */
    private locations: LocationMemory = new Map();
    /** Servers whose remembered places changed since they were last written. */
    private unsavedLocations = new Set<string>();
    private locationTimer: NodeJS.Timeout | undefined;

    private readonly treeChanged = new vscode.EventEmitter<PendingNode | undefined>();
    private readonly fileChanged = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    private readonly decorationsChanged = new vscode.EventEmitter<vscode.Uri[] | undefined>();
    private readonly lensesChanged = new vscode.EventEmitter<void>();
    private readonly liveSideChanged = new vscode.EventEmitter<vscode.Uri>();
    public readonly onDidChange = this.liveSideChanged.event;
    private readonly pushed = new vscode.EventEmitter<string>();
    /** Fired with the server URL after a pending change was written to the server and journaled. */
    public readonly onDidPush = this.pushed.event;
    private readonly connected = new vscode.EventEmitter<string>();
    /** Fired with the server URL each time signing in to a server succeeds in this window. */
    public readonly onDidConnect = this.connected.event;
    /** Writes to the server that can be undone: the Recently Pushed group. */
    private readonly recent: RecentWrites;

    public readonly onDidChangeTreeData = this.treeChanged.event;
    public readonly onDidChangeFile = this.fileChanged.event;
    public readonly onDidChangeFileDecorations = this.decorationsChanged.event;
    public readonly onDidChangeCodeLenses = this.lensesChanged.event;

    public constructor(context: vscode.ExtensionContext, api: Api, tree: MagnusTreeDataProvider, store: PendingStore) {
        this.context = context;
        this.api = api;
        this.tree = tree;
        this.store = store;
        this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
        this.statusItem.command = "magnus.pending.setMode";
        try {
            this.statusItem.name = "Magnus Mode";
        }
        catch {
            // A name only helps the status bar's own menu.
        }
        this.recent = new RecentWrites(api, tree, store, {
            hasPending: (serverUrl, contentUrl) => this.records.some(r => r.serverUrl === normalizeServer(serverUrl) && r.contentUrl === contentUrl),
            fileForReview: uri => {
                const record = isReviewUri(uri) ? this.recordForUri(uri) : undefined;

                return record ? liveUri(record) ?? undefined : undefined;
            },
            didWrite: (serverUrl, contentUrl) => {
                this.pushed.fire(serverUrl);

                // A review of this file shows the server's copy on its left. It changed.
                const record = this.records.find(r => r.serverUrl === normalizeServer(serverUrl) && r.contentUrl === contentUrl);

                if (record) {
                    this.liveSideChanged.fire(liveSideUri(record));
                }
            },
            flash
        });
        context.subscriptions.push(this.pushed, this.connected);
        // Subscribed here, before anything awaits, so no place the tree
        // reports while pending changes start up is missed.
        context.subscriptions.push(tree.onDidLearnLocations(learned => this.learnLocations(learned)));
        context.subscriptions.push(tree.onDidChangeExpansion(() => this.scheduleMarks()));
    }

    // #region Start up

    public async start(): Promise<void> {
        const { context } = this;

        await this.store.ensure();
        await this.loadLocations();

        this.treeView = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this, canSelectMany: true });
        this.recent.start(context);
        context.subscriptions.push(
            this.recent.onDidChangeRecords(() => {
                this.treeChanged.fire(undefined);
                this.updateBadge();
            }),
            this.treeView,
            this.statusItem,
            this.lensesChanged,
            this.liveSideChanged,
            vscode.workspace.registerTextDocumentContentProvider(LIVE_SCHEME, this),
            vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, this),
            vscode.languages.registerCodeLensProvider([{ scheme: "ttmagnus" }, { scheme: "ttmagnuss" }, { scheme: PENDING_SCHEME }], this),
            vscode.window.onDidChangeActiveTextEditor(() => this.updateActiveFile()),
            vscode.commands.registerCommand("magnus.pending.reviewActiveFile", () => this.reviewActiveFile()),
            this.treeChanged,
            this.fileChanged,
            this.decorationsChanged,
            vscode.workspace.registerFileSystemProvider(PENDING_SCHEME, this),
            vscode.window.registerFileDecorationProvider(this),
            vscode.commands.registerCommand("magnus.pending.refresh", () => this.refresh()),
            vscode.commands.registerCommand("magnus.pending.openDiff", (node: ChangeNode) => this.openDiff(node.record)),
            vscode.commands.registerCommand("magnus.pending.push", (node?: PendingNode | vscode.Uri, selected?: PendingNode[]) => this.pushCommand(node, selected)),
            vscode.commands.registerCommand("magnus.pending.discard", (node?: PendingNode | vscode.Uri, selected?: PendingNode[]) => this.discardCommand(node, selected)),
            vscode.commands.registerCommand("magnus.pending.pushAll", (node?: PendingNode) => this.pushAllCommand(node)),
            vscode.commands.registerCommand("magnus.pending.discardAll", (node?: PendingNode) => this.discardAllCommand(node)),
            vscode.commands.registerCommand("magnus.pending.pushAllForServer", () => this.pushAllCommand(undefined)),
            vscode.commands.registerCommand("magnus.pending.discardAllForServer", () => this.discardAllCommand(undefined)),
            vscode.commands.registerCommand("magnus.pending.pushAnyway", (node?: PendingNode | vscode.Uri) => this.pushAnywayCommand(node)),
            vscode.commands.registerCommand("magnus.pending.discardMine", (node?: PendingNode | vscode.Uri) => this.discardCommand(node)),
            vscode.commands.registerCommand("magnus.pending.seeServerChanges", (node?: PendingNode | vscode.Uri) => this.seeServerChangesCommand(node)),
            vscode.commands.registerCommand("magnus.pending.closeReview", () => this.closeReviewCommand()),
            vscode.commands.registerCommand("magnus.pending.setMode", (node?: ServerNode) => this.setModeCommand(node)),
            vscode.commands.registerCommand("magnus.pending.showCliSetup", () => this.setUpAssistants()),
            vscode.commands.registerCommand("magnus.pending.copyAgentSetup", () => this.copyAgentSetup()),
            vscode.commands.registerCommand("magnus.pending.showInServers", (node?: PendingNode | vscode.Uri) => this.showInServersCommand(node)),
            vscode.window.onDidChangeWindowState(state => {
 if (state.focused) {
 this.scheduleRefresh(); 
} 
}),
            { dispose: () => this.stopWatching() },
            { dispose: () => this.marksTimer && clearTimeout(this.marksTimer) },
            { dispose: () => this.saveLocationsNow() }
        );

        this.tree.contentGate = {
            read: (resource, contentUrl) => stagedContent(this.store, serverOfCloudUri(resource), contentUrl),
            write: (resource, contentUrl, content) => this.holdSave(resource, contentUrl, content)
        };

        this.shareSessions();
        await this.installCommand();
        await this.registerMcpServer();
        this.startWatching();
        await this.refresh();
    }

    /**
     * Connecting to a server in VS Code is the only sign-in. Each time one
     * succeeds, the session (never the password) is shared with the `magnus`
     * command through the store.
     */
    private shareSessions(): void {
        onSessionEstablished((serverUrl, cookie) => {
            this.store.saveSession(serverUrl, cookie).catch(error => console.error("Magnus: could not share the session", error));
            this.connected.fire(serverUrl);
        });

        const servers = this.context.globalState.get<string[]>("KnownServers", []);

        // Refresh the shared session for every saved server, so the command
        // works without first expanding each one. A server that is down or
        // refuses the sign-in simply gets no session.
        for (const server of servers) {
            this.api.login(server).catch(() => undefined);
        }

        // A removed server must not leave a usable session behind.
        this.store.listSessions().then(async sessions => {
            const known = new Set(servers.map(normalizeServer));

            for (const session of sessions) {
                if (!known.has(normalizeServer(session.serverUrl))) {
                    await this.store.removeSession(session.serverUrl);
                }
            }
        }).catch(() => undefined);
    }

    /**
     * Put the `magnus` command in the store's `bin` folder and on the PATH of
     * VS Code's own terminals. It runs on Node when there is one, and on the
     * runtime VS Code ships otherwise.
     */
    private async installCommand(): Promise<void> {
        const cli = join(this.context.extensionPath, "dist", "cli.js");
        const runtime = process.execPath;

        try {
            const { unixShim, windowsShim } = commandShims(cli, runtime);

            await fs.writeFile(join(this.store.binDir, "magnus"), unixShim, { mode: 0o755 });
            await fs.chmod(join(this.store.binDir, "magnus"), 0o755);
            await fs.writeFile(join(this.store.binDir, "magnus.cmd"), windowsShim);

            this.context.environmentVariableCollection.prepend("PATH", `${this.store.binDir}${process.platform === "win32" ? ";" : ":"}`);
        }
        catch (error) {
            console.error("Magnus: could not install the magnus command", error);
        }
    }

    /** Where an AI agent starts `magnus mcp` on this computer. */
    private mcpLaunchHere(): ReturnType<typeof mcpLaunch> {
        return mcpLaunch({ platform: process.platform, binDir: this.store.binDir, magnusHome: process.env.MAGNUS_HOME });
    }

    /**
     * Give VS Code's own agent the Magnus tools, through VS Code's standard
     * API for MCP servers. Older versions of VS Code have no such API, and
     * then nothing happens.
     */
    private async registerMcpServer(): Promise<void> {
        const api = mcpApi();

        await vscode.commands.executeCommand("setContext", "magnus:editorAgentHasTools", api !== null);

        if (!api) {
            return;
        }

        try {
            const launch = this.mcpLaunchHere();

            this.context.subscriptions.push(api.register(MCP_PROVIDER_ID, {
                provideMcpServerDefinitions: () => [api.stdioDefinition("Magnus", launch.command, launch.args, launch.env ?? {}, this.context.extension.packageJSON.version)]
            }));
        }
        catch (error) {
            console.error("Magnus: could not offer the Magnus tools to VS Code's agent", error);
        }
    }

    /** Copy the standard MCP entry for `magnus mcp`, for any AI agent or a person to add. */
    private async copyAgentSetup(): Promise<void> {
        await vscode.env.clipboard.writeText(agentSetupText({ platform: process.platform, binDir: this.store.binDir, magnusHome: process.env.MAGNUS_HOME }));
        flash("Magnus: setup for AI agents copied. Add it where your agent lists its MCP servers.");
    }

    /**
     * Make the `magnus` command available to terminals outside VS Code, and
     * confirm it works. AI agents that run commands use it this way.
     */
    private async setUpAssistants(): Promise<void> {
        const setUp = "Set Up";
        const choice = await vscode.window.showInformationMessage(
            "Make the magnus command available in every terminal?",
            {
                modal: true,
                detail: [
                    "This lets an AI agent that runs commands on this computer use the magnus command from any terminal, not only the ones inside VS Code.",
                    "A change from an agent never goes live by itself in Review mode. It waits in the Pending list in Magnus until you look at it and click Push.",
                    "Magnus will add one line to your terminal's startup file so the command can be found. You only do this once."
                ].join("\n\n")
            },
            setUp
        );

        if (choice !== setUp) {
            return;
        }

        try {
            await this.applyShellSetup();
            await this.checkCommandRuns();
        }
        catch (error) {
            vscode.window.showErrorMessage(
                `Magnus could not finish setting up the magnus command: ${error instanceof Error ? error.message : String(error)}`,
                { modal: true, detail: "Nothing on your Rock server was changed. Send this message to whoever supports Magnus for you." }
            );
            return;
        }

        flash("Magnus: the magnus command is ready in new terminals.");
    }

    /** Add the command's folder to the shell's startup file, or to the Windows user path. */
    private async applyShellSetup(): Promise<void> {
        const home = homedir();
        const existing: Record<string, string> = {};

        for (const path of candidateProfiles(home)) {
            try {
                existing[path] = await fs.readFile(path, "utf8");
            }
            catch {
                // The file does not exist yet.
            }
        }

        const plan = planShellSetup({
            platform: process.platform,
            shell: process.env.SHELL ?? "",
            home,
            binDir: this.store.binDir,
            existing
        });

        if (plan.kind === "windows-user-path") {
            await this.addToWindowsUserPath(plan.binDir);
        }
        else if (plan.kind === "edit-profiles") {
            for (const edit of plan.edits) {
                await fs.mkdir(dirname(edit.path), { recursive: true });
                await fs.appendFile(edit.path, edit.append, "utf8");
            }
        }
    }

    private addToWindowsUserPath(binDir: string): Promise<void> {
        const script = [
            "$dir = $env:MAGNUS_BIN",
            "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
            "if (-not $current) { $current = '' }",
            "if (($current -split ';') -notcontains $dir) {",
            "  [Environment]::SetEnvironmentVariable('Path', ($current.TrimEnd(';') + ';' + $dir).TrimStart(';'), 'User')",
            "}"
        ].join("\n");

        return new Promise((resolve, reject) => {
            execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, MAGNUS_BIN: binDir } },
                error => error ? reject(new Error("Windows would not update your user path.")) : resolve());
        });
    }

    /** Run the installed command once, so "set up" means it really works. */
    private checkCommandRuns(): Promise<void> {
        const command = join(this.store.binDir, process.platform === "win32" ? "magnus.cmd" : "magnus");

        return new Promise((resolve, reject) => {
            execFile(command, ["help"], { shell: process.platform === "win32", timeout: 15000 }, (error, stdout) => {
                if (error || !stdout.includes("magnus")) {
                    reject(new Error("the magnus command did not start on this computer."));
                }
                else {
                    resolve();
                }
            });
        });
    }

    // #endregion

    // #region Where files sit in the Servers list

    /** Read the places remembered in earlier sessions, without losing any the tree reported meanwhile. */
    private async loadLocations(): Promise<void> {
        try {
            const stored = await this.store.readLocations();

            for (const [server, places] of stored) {
                const current = this.locations.get(server);

                if (!current) {
                    this.locations.set(server, places);
                    continue;
                }
                for (const [key, place] of places) {
                    if (!current.has(key)) {
                        current.set(key, place);
                    }
                }
            }
        }
        catch (error) {
            console.error("Magnus: could not read where files sit in the Servers list", error);
        }
    }

    /**
     * The tree loaded some files. Remember their places, write them a little
     * later, and repair any pending change that was waiting for one of them.
     * Runs on every tree load, so it does no disk work itself.
     */
    private learnLocations(learned: LearnedLocation[]): void {
        try {
            const { changedServers, newlyKnown } = mergeLocations(this.locations, learned, Date.now());

            for (const server of changedServers) {
                this.unsavedLocations.add(server);
            }
            if (changedServers.size > 0 && !this.locationTimer) {
                this.locationTimer = setTimeout(() => this.saveLocationsNow(), LOCATION_SAVE_DELAY_MS);
            }
            if (newlyKnown.size > 0 && this.records.some(r => !hasKnownPlace(r) && newlyKnown.has(locationKey(r.serverUrl, r.contentUrl)))) {
                this.scheduleRefresh();
            }
        }
        catch (error) {
            console.error("Magnus: could not remember where files sit in the Servers list", error);
        }
    }

    private saveLocationsNow(): void {
        if (this.locationTimer) {
            clearTimeout(this.locationTimer);
            this.locationTimer = undefined;
        }

        const servers = [...this.unsavedLocations];

        this.unsavedLocations.clear();

        for (const server of servers) {
            const places = this.locations.get(server);

            if (places) {
                this.store.saveLocations(server, places).catch(error => console.error("Magnus: could not save where files sit in the Servers list", error));
            }
        }
    }

    /**
     * Where a file sits in the Servers list: what the tree knows now, then
     * what it learned in an earlier session, and otherwise not known.
     */
    private placeFor(serverUrl: string, contentUrl: string, resource: vscode.Uri | null): PlaceChoice {
        try {
            const live = resource ? this.tree.getDisplayPath(resource) : null;

            return choosePlace(contentUrl, live, lookupLocation(this.locations, serverUrl, contentUrl));
        }
        catch (error) {
            console.error("Magnus: could not work out where a file sits in the Servers list", error);
            return choosePlace(contentUrl, null, null);
        }
    }

    /**
     * Give every pending change whose place is not known its real place, when
     * that is now known. Only the place changes; the content, timestamps and
     * base copy are kept. A record changed meanwhile is left for the next
     * refresh. Returns the records as they now are.
     */
    private async repairPlaces(records: PendingRecord[]): Promise<PendingRecord[]> {
        const result: PendingRecord[] = [];

        for (const record of records) {
            let repaired: PendingRecord | null = null;

            if (!hasKnownPlace(record)) {
                try {
                    const place = this.placeFor(record.serverUrl, record.contentUrl, liveUri(record));

                    repaired = planPlaceRepair(record, place.displayPathKnown ? place.displayPath : null);

                    if (repaired) {
                        const fresh = await this.store.readPending(record.id);

                        if (fresh && fresh.updatedAt === record.updatedAt) {
                            await this.store.savePending(repaired);
                        }
                        else {
                            repaired = null;
                        }
                    }
                }
                catch (error) {
                    console.error("Magnus: could not repair where a pending change sits", error);
                    repaired = null;
                }
            }

            result.push(repaired ?? record);
        }

        return result;
    }

    // #endregion

    // #region Watching the store

    private startWatching(): void {
        for (const folder of [this.store.pendingDir, this.store.root]) {
            try {
                const watcher = watchFolder(folder, (_event, name) => {
                    // Remembered places are this window's own bookkeeping, not pending changes.
                    // Undo records are watched by the Recently Pushed group itself.
                    if (folder === this.store.root && typeof name === "string" && (name.startsWith("locations") || name.startsWith("undo"))) {
                        return;
                    }
                    this.scheduleRefresh();
                });

                watcher.on("error", () => undefined);
                this.watchers.push(watcher);
            }
            catch (error) {
                console.error(`Magnus: could not watch ${folder}`, error);
            }
        }
    }

    private stopWatching(): void {
        for (const watcher of this.watchers) {
            watcher.close();
        }

        this.watchers = [];

        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }
    }

    private scheduleRefresh(): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }

        this.refreshTimer = setTimeout(() => {
 this.refresh().catch(error => console.error("Magnus: refresh failed", error)); 
}, 200);
    }

    private async refresh(): Promise<void> {
        const before = new Map(this.records.map(r => [r.id, r]));
        const previousModes = this.modes;
        // Repairing places first means the counts, the dots and the Pending
        // list below are all drawn from real places.
        const records = await this.repairPlaces(await this.store.listPending());
        const servers = new Set<string>([
            ...this.context.globalState.get<string[]>("KnownServers", []).map(normalizeServer),
            ...records.map(r => r.serverUrl)
        ]);
        const modes = new Map<string, ServerMode>();

        for (const server of servers) {
            modes.set(server, await this.store.getMode(server));
        }

        this.records = records;
        this.modes = modes;

        for (const id of [...this.stale]) {
            if (!records.some(r => r.id === id)) {
                this.stale.delete(id);
            }
        }

        // Repaint everything that shows pending state: the Pending list and
        // the marks in the Servers list, including each server's count.
        this.treeChanged.fire(undefined);
        this.updateMarks();

        const changed: vscode.FileChangeEvent[] = [];

        for (const record of records) {
            const old = before.get(record.id);

            if (old && old.updatedAt !== record.updatedAt) {
                changed.push({ type: vscode.FileChangeType.Changed, uri: pendingUri(record) });
            }
        }
        if (changed.length > 0) {
            this.fileChanged.fire(changed);
        }

        // An open file shows its held version in review mode, so anything
        // that adds, edits or removes a pending change means the file's
        // editor has to look again. So does a change of mode.
        const after = new Map(records.map(r => [r.id, r]));
        const modeChanged = new Set([...modes.keys()].filter(server => (previousModes.get(server) ?? "propose") !== modes.get(server)));

        for (const record of new Set([...before.values(), ...records])) {
            const was = before.get(record.id);
            const now = after.get(record.id);

            if (!was || !now || was.updatedAt !== now.updatedAt || modeChanged.has(record.serverUrl)) {
                const resource = liveUri(record);

                if (resource) {
                    this.tree.notifyFileChanged(resource);
                }
                this.liveSideChanged.fire(liveSideUri(record));
            }
        }

        await vscode.commands.executeCommand("setContext", "magnus:noPending", records.length === 0);
        this.updateBadge();
        this.updateStatus();
        this.lensesChanged.fire();
        await this.updateActiveFile();
    }

    /** Work out the marks again soon, after a burst of rows opening, closing or loading. */
    private scheduleMarks(): void {
        if (this.marksTimer) {
            clearTimeout(this.marksTimer);
        }

        this.marksTimer = setTimeout(() => {
            this.marksTimer = undefined;
            this.updateMarks();
        }, MARKS_DELAY_MS);
    }

    /**
     * Work out where each pending change shows its mark in the Servers list
     * and repaint the marks. A nicety only: it never fails a refresh.
     */
    private updateMarks(): void {
        try {
            const inputs = this.records.map(r => ({ serverUrl: normalizeServer(r.serverUrl), displayPath: hasKnownPlace(r) ? r.displayPath : null }));

            this.marks = planPendingMarks(inputs, this.tree.rowStates());
            this.decorationsChanged.fire(undefined);
        }
        catch (error) {
            console.error("Magnus: could not work out the pending marks in the Servers list", error);
        }
    }

    private updateBadge(): void {
        if (!this.treeView) {
            return;
        }

        const count = this.records.length;

        // `badge` arrived after the oldest VS Code this extension supports.
        try {
            (this.treeView as unknown as { badge?: { value: number; tooltip: string } }).badge = pendingViewBadge({ pending: count, recentWrites: this.recent.count });
        }
        catch {
            // Older VS Code: no badge.
        }

        this.treeView.description = count > 0 ? String(count) : undefined;
    }

    /**
     * The mode, always in view while a Magnus file is open: it decides what
     * Save does. With no Magnus file open, only direct mode is called out.
     */
    private updateStatus(): void {
        const active = vscode.window.activeTextEditor?.document.uri;
        const isMagnusFile = active && (active.scheme === "ttmagnus" || active.scheme === "ttmagnuss");
        const direct = [...this.modes.entries()].filter(([, mode]) => mode === "direct").map(([server]) => hostOf(server));

        if (isMagnusFile) {
            const server = normalizeServer(serverOfCloudUri(active));
            const mode = this.modes.get(server) ?? "propose";

            this.statusItem.text = modeStatusText(mode);
            this.statusItem.tooltip = modeStatusTooltip(mode, hostOf(server));
            this.statusItem.backgroundColor = mode === "direct" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
            this.statusItem.show();
            return;
        }

        if (direct.length === 0) {
            this.statusItem.hide();
            return;
        }

        this.statusItem.text = modeStatusText("direct");
        this.statusItem.tooltip = directServersTooltip(direct);
        this.statusItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
        this.statusItem.show();
    }

    // #endregion

    // #region Tree

    public getTreeItem(node: PendingNode): vscode.TreeItem {
        if (node.kind === "recentGroup") {
            return this.recent.groupItem();
        }
        if (node.kind === "recentWrite") {
            return this.recent.rowItem(node);
        }
        if (node.kind === "server") {
            // The short name and a bare count: the row has little room.
            const item = new vscode.TreeItem(serverDisplayName(node.serverUrl, this.knownServers()), vscode.TreeItemCollapsibleState.Expanded);

            item.description = node.mode === "direct" ? `${node.count}  ·  direct mode` : `${node.count}`;
            item.iconPath = new vscode.ThemeIcon(node.mode === "direct" ? "warning" : "server");
            item.contextValue = "pendingServer";
            item.tooltip = `${hostOf(node.serverUrl)}\n\n${node.mode === "direct"
                ? "Direct mode: saves go live on this server at once."
                : "Review mode: saves wait here until you push them."}`;

            return item;
        }

        if (node.kind === "group") {
            const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);

            item.description = `${node.ids.length}`;
            item.contextValue = "pendingGroup";
            item.tooltip = `${node.key}\n\n${node.ids.length === 1 ? "1 pending change" : `${node.ids.length} pending changes`}`;

            return item;
        }

        const { record } = node;
        const placeKnown = hasKnownPlace(record);
        const item = new vscode.TreeItem(node.label ?? (placeKnown ? splitDisplay(record.displayPath).name : nameOf(record)), vscode.TreeItemCollapsibleState.None);
        const tooltip = new vscode.MarkdownString();

        tooltip.appendText(`${placeKnown ? record.displayPath : nameOf(record)}\n\n`);
        if (record.note) {
            tooltip.appendText(`${record.note}\n\n`);
        }
        if (this.stale.has(record.id)) {
            tooltip.appendText("The server copy changed after this change was made. Click to compare the two sides.\n\n");
        }
        tooltip.appendText(`Proposed ${describeAge(record.updatedAt, new Date())} from ${record.source === "cli" ? "the magnus command" : "the editor"}.`);

        // A change skipped because the server copy moved says so on its row.
        const stale = this.stale.has(record.id) ? "changed on the server" : "";

        // The note is in the hover; the row keeps its room for the name.
        item.description = stale || undefined;
        item.tooltip = tooltip;
        item.iconPath = new vscode.ThemeIcon("git-pull-request-draft");
        item.contextValue = "pendingChange";
        item.resourceUri = pendingUri(record);
        item.command = { command: "magnus.pending.openDiff", title: "Review Pending Change", arguments: [node] };

        return item;
    }

    public getChildren(node?: PendingNode): PendingNode[] {
        if (!node) {
            const servers = [...new Set(this.records.map(r => r.serverUrl))].sort();
            const recentGroup = this.recent.groupNode();

            return [
                ...servers.map((serverUrl): ServerNode => ({
                    kind: "server",
                    serverUrl,
                    mode: this.modes.get(serverUrl) ?? "propose",
                    count: this.records.filter(r => r.serverUrl === serverUrl).length
                })),
                ...(recentGroup ? [recentGroup] : [])
            ];
        }

        if (node.kind === "recentGroup") {
            return this.recent.children();
        }
        if (node.kind === "change" || node.kind === "recentWrite") {
            return [];
        }

        const { groups, loose } = arrangePending(this.records.filter(r => r.serverUrl === node.serverUrl));

        if (node.kind === "server") {
            return [
                ...groups.map((group): GroupNode => ({
                    kind: "group",
                    serverUrl: node.serverUrl,
                    key: group.key,
                    label: group.label,
                    ids: group.rows.map(row => row.item.id)
                })),
                ...loose.map((row): ChangeNode => ({ kind: "change", record: row.item, label: row.label }))
            ];
        }

        const group = groups.find(each => each.key === node.key);

        return (group?.rows ?? []).map((row): ChangeNode => ({ kind: "change", record: row.item, label: row.label }));
    }

    // #endregion

    // #region The proposed side of the diff, as an editable file

    public watch(): vscode.Disposable {
        return { dispose: () => undefined };
    }

    private async requireRecord(uri: vscode.Uri): Promise<PendingRecord> {
        const record = await this.store.readPending(idFromReviewUri(uri));

        if (!record) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }

        return record;
    }

    public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const record = await this.requireRecord(uri);

        return {
            type: vscode.FileType.File,
            ctime: Date.parse(record.createdAt),
            mtime: Date.parse(record.updatedAt),
            size: proposedBytes(record).byteLength
        };
    }

    public async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        return proposedBytes(await this.requireRecord(uri));
    }

    /** Saving the right-hand side edits the proposal. Nothing reaches the server. */
    public async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
        const record = await this.requireRecord(uri);

        await this.store.savePending({
            ...record,
            contentBase64: Buffer.from(content).toString("base64"),
            updatedAt: new Date().toISOString()
        });
    }

    public readDirectory(): [string, vscode.FileType][] {
        return [];
    }

    public createDirectory(): void {
        throw vscode.FileSystemError.NoPermissions("Pending changes cannot be created here.");
    }

    public delete(): void {
        throw vscode.FileSystemError.NoPermissions("Discard a pending change from the Pending view.");
    }

    public rename(): void {
        throw vscode.FileSystemError.NoPermissions("Pending changes cannot be renamed.");
    }

    // #endregion

    // #region The open file's own pending state

    /** The pending change for a cloud-mode file, if one is waiting. */
    private recordForLive(uri: vscode.Uri | undefined): PendingRecord | undefined {
        if (!uri || (uri.scheme !== "ttmagnus" && uri.scheme !== "ttmagnuss")) {
            return undefined;
        }

        const key = uri.toString();

        return this.records.find(r => liveUri(r)?.toString() === key);
    }

    /**
     * Show, in the editor itself, that the open file has a change waiting: a
     * title bar button and a status bar item. The line at the top of the file
     * comes from `provideCodeLenses`.
     */
    private async updateActiveFile(): Promise<void> {
        const record = this.recordForLive(vscode.window.activeTextEditor?.document.uri);

        const active = vscode.window.activeTextEditor?.document.uri;

        // A review of a change whose server copy moved offers Push Mine
        // Anyway and Discard Mine in its title bar.
        const reviewed = active && isReviewUri(active) ? this.recordForUri(active) : undefined;
        const reviewStale = reviewed !== undefined && this.stale.has(reviewed.id);

        await vscode.commands.executeCommand("setContext", "magnus:activeFileHasPending", record !== undefined);
        await vscode.commands.executeCommand("setContext", "magnus:reviewStale", reviewStale);
        await vscode.commands.executeCommand("setContext", "magnus:reviewStaleHasBase", reviewStale && baseBytes(reviewed) !== null);
        this.updateStatus();

    }

    private async reviewActiveFile(): Promise<void> {
        const record = this.recordForLive(vscode.window.activeTextEditor?.document.uri);

        if (record) {
            await this.openDiff(record);
        }
        else {
            vscode.window.showInformationMessage("This file has no pending change.");
        }
    }

    /**
     * A line above the first line of a file that has a pending change, and
     * above the editable side of its review.
     */
    public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
        if (document.uri.scheme === PENDING_SCHEME) {
            return this.reviewLenses(document);
        }

        const record = this.recordForLive(document.uri);

        if (!record) {
            return [];
        }

        const top = new vscode.Range(0, 0, 0, 0);
        const node: ChangeNode = { kind: "change", record };
        // The keybindings in package.json leave out SQL files, so their shortcuts are not shown there.
        const keys = (which: "push" | "review"): string => document.languageId === "sql" ? "" : `  ·  ${shortcutText(process.platform, which)}`;

        return [
            new vscode.CodeLens(top, {
                title: this.modes.get(record.serverUrl) === "direct"
                    ? "$(clock) Magnus: a pending change is waiting for this file. You are looking at the live version."
                    : "$(clock) Magnus: this file has changes that are NOT live yet. You are looking at the pending version.",
                command: "magnus.pending.openDiff",
                arguments: [node]
            }),
            new vscode.CodeLens(top, { title: `Review${keys("review")}`, command: "magnus.pending.openDiff", arguments: [node] }),
            new vscode.CodeLens(top, { title: `Push${keys("push")}`, command: "magnus.pending.push", arguments: [node] }),
            new vscode.CodeLens(top, { title: "Discard", command: "magnus.pending.discard", arguments: [node] })
        ];
    }

    /** The actions above "your pending change" in a review. */
    private reviewLenses(document: vscode.TextDocument): vscode.CodeLens[] {
        const record = this.recordForUri(document.uri);

        if (!record) {
            return [];
        }

        const top = new vscode.Range(0, 0, 0, 0);
        const node: ChangeNode = { kind: "change", record };

        if (this.stale.has(record.id)) {
            const lenses = [
                new vscode.CodeLens(top, { title: "$(warning) The server copy changed after you saved your change.", command: "" }),
                new vscode.CodeLens(top, { title: "Push Mine Anyway", command: "magnus.pending.pushAnyway", arguments: [node] }),
                new vscode.CodeLens(top, { title: "Discard Mine", command: "magnus.pending.discardMine", arguments: [node] })
            ];

            if (baseBytes(record)) {
                lenses.push(new vscode.CodeLens(top, { title: "See What Changed on the Server", command: "magnus.pending.seeServerChanges", arguments: [node] }));
            }

            return lenses;
        }

        return [
            new vscode.CodeLens(top, {
                title: document.languageId === "sql" ? "Push" : `Push  ·  ${shortcutText(process.platform, "push")}`,
                command: "magnus.pending.push",
                arguments: [node]
            }),
            new vscode.CodeLens(top, { title: "Discard", command: "magnus.pending.discard", arguments: [node] }),
            new vscode.CodeLens(top, { title: "Close  ·  Escape", command: "magnus.pending.closeReview" })
        ];
    }

    // #endregion

    // #region Review mode: what the server has, and what Save does

    /**
     * The read-only sides of a review. "On the server now" is always read
     * from the server, never the held version, and each read re-checks
     * whether the server copy moved since the change was made.
     */
    public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const record = await this.store.readPending(idFromReviewUri(uri));

        if (!record) {
            return "";
        }

        if (uri.scheme === BASE_SCHEME) {
            const base = baseBytes(record);

            return base ? Buffer.from(base).toString("utf8") : "";
        }

        const live = await this.api.getFileContent(record.contentUrl);

        this.setStale(record.id, classifyPush(record.baseFingerprint, fingerprint(live), fingerprint(proposedBytes(record))) === "stale");

        return Buffer.from(live).toString("utf8");
    }

    /**
     * Called for every save of a cloud-mode file. In review mode the save is
     * held and this returns true, so nothing is written to the server.
     */
    private async holdSave(resource: vscode.Uri, contentUrl: string, content: Uint8Array): Promise<boolean> {
        const serverUrl = serverOfCloudUri(resource);
        // Never the file's internal address: if its place is not known, the
        // record says so, and is repaired once the Servers list shows the file.
        const place = this.placeFor(serverUrl, contentUrl, resource);
        const outcome = await stageSave(this.store, {
            serverUrl,
            contentUrl,
            displayPath: place.displayPath,
            displayPathKnown: place.displayPathKnown,
            content,
            readLive: url => this.api.getFileContent(url),
            now: () => new Date()
        });

        // Direct mode: written here rather than by the Servers list, so what
        // it replaced is kept for Undo. A failed write throws, as before.
        if (outcome.kind === "write-live") {
            await this.recent.writeDirect(serverUrl, contentUrl, content, place);
            return true;
        }

        this.scheduleRefresh();

        if (outcome.kind === "matches-live") {
            flash("Magnus: this file matches what is live. Nothing is pending.");
            return true;
        }


        return true;
    }

    // #endregion

    // #region Decorations

    public provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
        if (uri.scheme !== "ttmagnus" && uri.scheme !== "ttmagnuss") {
            return undefined;
        }

        const key = uri.toString();
        const color = new vscode.ThemeColor("gitDecoration.modifiedResourceForeground");

        if (this.records.some(r => liveUri(r)?.toString() === key)) {
            return { badge: "P", tooltip: "A pending change is waiting for this file", color };
        }

        // A server shows its count. Below it, a row shows a dot when it is
        // the closest row in view to pending changes inside it. Worked out
        // from the names a person sees, because server URIs are not
        // guaranteed to nest.
        try {
            const path = this.tree.getDisplayPath(uri);

            if (path === null) {
                return undefined;
            }

            const server = normalizeServer(serverOfCloudUri(uri));

            if (path === "/") {
                const shown = serverBadge(this.marks.serverCounts.get(server) ?? 0);

                return shown ? { ...shown, color } : undefined;
            }

            const count = this.marks.dots.get(placeKey(server, path)) ?? 0;

            return count > 0 ? { badge: "•", tooltip: pendingInsideTooltip(count), color } : undefined;
        }
        catch (error) {
            console.error("Magnus: could not mark a node with pending changes", error);
            return undefined;
        }
    }

    // #endregion

    // #region Review, push and discard

    private async openDiff(record: PendingRecord, preview = true): Promise<void> {
        const left = liveSideUri(record);

        this.liveSideChanged.fire(left);

        await vscode.commands.executeCommand(
            "vscode.diff",
            left,
            pendingUri(record),
            reviewTitle(nameOf(record)),
            { preview }
        );
    }

    /** The pending change behind a cloud file or any side of a review. */
    private recordForUri(uri: vscode.Uri | undefined): PendingRecord | undefined {
        if (!uri) {
            return undefined;
        }
        if (isReviewUri(uri)) {
            const id = idFromReviewUri(uri);

            return this.records.find(r => r.id === id);
        }

        return this.recordForLive(uri);
    }

    /** Whether the editor in focus shows this record's file or one side of its review. */
    private isShowing(record: PendingRecord, uri: vscode.Uri | undefined): boolean {
        return uri !== undefined && this.recordForUri(uri)?.id === record.id;
    }

    /**
     * The records a command applies to: the selection, a server's records, or
     * one. With nothing passed, as from a keyboard shortcut, the file in focus.
     */
    private targets(node?: PendingNode | vscode.Uri, selected?: PendingNode[]): PendingRecord[] {
        // From an editor title bar the argument is the file's URI, not a tree node.
        if (node instanceof vscode.Uri) {
            const record = this.recordForUri(node);

            return record ? [record] : [];
        }

        // Rows of the Recently Pushed group are never pushed or discarded.
        const nodes = (Array.isArray(selected) && selected.length > 0 && selected.every(n => n && typeof n === "object" && "kind" in n)
            ? selected
            : node ? [node] : []).filter(isPendingNode);

        if (nodes.length === 0 && (node || (Array.isArray(selected) && selected.length > 0))) {
            return [];
        }

        if (nodes.length === 0) {
            const record = this.recordForUri(vscode.window.activeTextEditor?.document.uri);

            return record ? [record] : [];
        }

        const picked = new Map<string, PendingRecord>();

        for (const each of nodes) {
            const records = each.kind === "server"
                ? this.records.filter(r => r.serverUrl === each.serverUrl)
                : each.kind === "group"
                    ? this.records.filter(r => each.ids.includes(r.id))
                    : [each.record];

            for (const record of records) {
                picked.set(record.id, record);
            }
        }

        return [...picked.values()];
    }

    private async pushCommand(node?: PendingNode | vscode.Uri, selected?: PendingNode[]): Promise<void> {
        const records = this.targets(node, selected);

        if (records.length === 0) {
            vscode.window.showInformationMessage("Choose a pending change in the Magnus Pending view to push.");
            return;
        }

        if (records.length > 1) {
            const push = `Push ${records.length} Changes`;
            const choice = await vscode.window.showWarningMessage(
                `Push ${records.length} pending changes? They go live on the server at once.`,
                { modal: true },
                push
            );

            if (choice !== push) {
                return;
            }
        }

        await this.runPush(records, false);
    }

    /**
     * Push each record. With `force`, a file that changed on the server is
     * overwritten; the caller has already asked. Without it, such a file is
     * left alone and its comparison is opened instead.
     */
    private async runPush(records: PendingRecord[], force: boolean): Promise<void> {
        const focused = vscode.window.activeTextEditor?.document.uri;
        const done: { record: PendingRecord; result: "pushed" | "already-applied"; undo: UndoRecord | null; startedHere: boolean }[] = [];
        const stale: PendingRecord[] = [];

        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Magnus: pushing" }, async progress => {
            for (const record of records) {
                progress.report({ message: shownPlace(record) });

                try {
                    const { result, undo, storedDifferently } = await this.pushOne(record, force);

                    if (storedDifferently) {
                        vscode.window.showWarningMessage(`${nameOf(record)} was pushed, but the server stored it differently from what was sent. Open the file to check it.`);
                    }
                    if (result === "stale") {
                        stale.push(record);
                    }
                    else if (result !== "missing") {
                        done.push({ record, result, undo, startedHere: this.isShowing(record, focused) });
                    }
                }
                catch (error) {
                    vscode.window.showErrorMessage(`Could not push ${shownPlace(record)}: ${errorText(error)}. The pending change is still waiting.`);
                }
            }
        });

        await this.refresh();

        for (const each of done) {
            await this.tidyUp(each.record, each.startedHere);
        }

        if (done.length === 1) {
            const { record, result, undo } = done[0];

            // A push needs no word: the row moves to Recently Pushed. Only the
            // surprise does: the server already had this content.
            if (result === "already-applied") {
                flash(alreadyLiveMessage(nameOf(record)));
            }
        }

        if (done.some(each => each.undo)) {
            this.recent.scheduleReload();
        }

        // A file that changed on the server: nothing was written. Show both
        // sides, and say what to do in one plain line.
        for (const record of stale) {
            try {
                await this.openDiff(record, stale.length === 1);
            }
            catch (error) {
                console.error("Magnus: could not open the comparison", error);
            }
            vscode.window.showWarningMessage(staleMessage(nameOf(record)));
        }
    }

    /** Push one record and say what happened. Nothing is shown to the person here. */
    private async pushOne(stored: PendingRecord, force: boolean): Promise<{ result: "pushed" | "already-applied" | "stale" | "missing"; undo: UndoRecord | null; storedDifferently: boolean }> {
        // Read the record again: the proposal may have been edited or replaced
        // since the tree was drawn, and an unsaved edit in the diff must not
        // be left behind.
        const dirty = vscode.workspace.textDocuments.find(d => d.isDirty && d.uri.toString() === pendingUri(stored).toString());

        if (dirty) {
            await dirty.save();
        }

        const result = await pushPending(stored.id, {
            store: this.store,
            read: url => this.api.getFileContent(url),
            write: (url, content) => this.api.updateFileContent(url, content),
            // A normal push never overwrites a newer server copy. It notes the
            // change as out of date, and the person decides in the comparison.
            confirmStale: async () => {
                if (force) {
                    return true;
                }
                this.setStale(stored.id, true);
                return false;
            },
            now: () => new Date(),
            log: error => console.error("Magnus: could not remember a push for Undo", error)
        });

        if (result.kind === "missing") {
            return { result: "missing", undo: null, storedDifferently: false };
        }
        if (result.kind === "declined") {
            return { result: "stale", undo: null, storedDifferently: false };
        }

        this.setStale(stored.id, false);

        if (result.kind === "pushed") {
            this.pushed.fire(stored.serverUrl);
        }

        return result.kind === "pushed"
            ? { result: "pushed", undo: result.undo, storedDifferently: result.storedDifferently }
            : { result: result.kind, undo: null, storedDifferently: false };
    }

    /**
     * After a push or discard: close the review, make the file show what the
     * server has, and bring the file forward if it already had its own tab. None of this may stop the push or discard itself.
     */
    private async tidyUp(record: PendingRecord, startedHere: boolean): Promise<void> {
        try {
            const resource = liveUri(record);
            // Looked up before the review closes, so only a tab the person
            // already had counts.
            const fileTabOpen = resource !== null && this.hasFileTab(resource);
            const closed = await this.closeReviews(record.id);

            if (!resource) {
                return;
            }

            this.tree.notifyFileChanged(resource);

            if (showFileAfterTidyUp(fileTabOpen, closed, startedHere)) {
                await vscode.window.showTextDocument(resource, { preview: false });
            }
        }
        catch (error) {
            console.error("Magnus: could not tidy up after a pending change", error);
        }
    }

    /** Whether the file has a tab of its own, not counting a review of it. */
    private hasFileTab(resource: vscode.Uri): boolean {
        const tabGroups = (vscode.window as { tabGroups?: vscode.TabGroups }).tabGroups;

        if (!tabGroups) {
            return vscode.workspace.textDocuments.some(document => document.uri.toString() === resource.toString());
        }

        return tabGroups.all.some(group => group.tabs.some(tab =>
            tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === resource.toString()));
    }

    /** Close every open tab that shows a side of this record's review. Returns whether any was open. */
    private async closeReviews(id: string): Promise<boolean> {
        const tabGroups = (vscode.window as { tabGroups?: vscode.TabGroups }).tabGroups;

        if (!tabGroups) {
            return false;
        }

        const ours = (uri: vscode.Uri): boolean => isReviewUri(uri) && idFromReviewUri(uri) === id;
        const tabs = tabGroups.all.flatMap(group => group.tabs).filter(tab => {
            const input = tab.input;

            if (input instanceof vscode.TabInputTextDiff) {
                return ours(input.original) || ours(input.modified);
            }

            return input instanceof vscode.TabInputText && ours(input.uri);
        });

        if (tabs.length === 0) {
            return false;
        }

        await tabGroups.close(tabs, true);
        return true;
    }

    /** Remember whether a record's server copy moved, and update what the editor offers. */
    private setStale(id: string, isStale: boolean): void {
        const had = this.stale.has(id);

        if (isStale) {
            this.stale.add(id);
        }
        else {
            this.stale.delete(id);
        }

        if (had !== isStale) {
            this.treeChanged.fire(undefined);
            this.lensesChanged.fire();
            this.updateActiveFile().catch(() => undefined);
        }
    }

    /** "Push Mine Anyway": overwrite a newer server copy, after asking once. */
    private async pushAnywayCommand(node?: PendingNode | vscode.Uri): Promise<void> {
        const [record] = this.targets(node);

        if (!record) {
            return;
        }

        // The safe choice comes first, so it is the one Enter takes. Escape
        // closes the dialog, which also pushes nothing.
        const goBack: vscode.MessageItem = { title: "Go Back" };
        const overwrite: vscode.MessageItem = { title: "Push Mine Anyway" };
        const choice = await vscode.window.showWarningMessage(
            `Push your change to ${nameOf(record)} anyway?`,
            { modal: true, detail: "The newer content on the server will be replaced by your change." },
            goBack,
            overwrite
        );

        if (choice !== overwrite) {
            return;
        }

        await this.runPush([record], true);
    }

    /** A second comparison: what the server had when the change was made, and what it has now. */
    private async seeServerChangesCommand(node?: PendingNode | vscode.Uri): Promise<void> {
        const [record] = this.targets(node);

        if (!record) {
            return;
        }
        if (!baseBytes(record)) {
            vscode.window.showInformationMessage(`Magnus did not keep a copy of ${nameOf(record)} from when you saved your change, so it cannot show what changed on the server.`);
            return;
        }

        const right = liveSideUri(record);

        this.liveSideChanged.fire(right);
        await vscode.commands.executeCommand("vscode.diff", baseSideUri(record), right, serverChangesTitle(nameOf(record)), { preview: false });
    }

    /** Escape in a review: close it and go back to the file itself. */
    private async closeReviewCommand(): Promise<void> {
        const record = this.recordForUri(vscode.window.activeTextEditor?.document.uri);

        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");

        const resource = record ? liveUri(record) : null;

        if (resource) {
            try {
                await vscode.window.showTextDocument(resource, { preview: false });
            }
            catch (error) {
                console.error("Magnus: could not open the file after closing its review", error);
            }
        }
    }

    private async discardCommand(node?: PendingNode | vscode.Uri, selected?: PendingNode[]): Promise<void> {
        const records = this.targets(node, selected);

        if (records.length === 0) {
            return;
        }

        // Keeping the change comes first, so it is the one Enter takes.
        const keep: vscode.MessageItem = { title: records.length === 1 ? "Keep My Change" : "Keep My Changes" };
        const discard: vscode.MessageItem = { title: records.length === 1 ? "Discard" : `Discard ${records.length} Changes` };
        const choice = await vscode.window.showWarningMessage(
            records.length === 1
                ? `Discard your change to ${nameOf(records[0])}?`
                : `Discard ${records.length} pending changes?`,
            { modal: true, detail: "The server is not changed. Your change is deleted from this computer and cannot be recovered." },
            keep,
            discard
        );

        if (choice !== discard) {
            return;
        }

        await this.discardRecords(records);
    }

    /** Delete these pending changes from this computer and tidy up their tabs. The caller has asked. */
    private async discardRecords(records: PendingRecord[]): Promise<void> {
        const focused = vscode.window.activeTextEditor?.document.uri;
        const startedHere = new Map(records.map(r => [r.id, this.isShowing(r, focused)]));

        for (const record of records) {
            // An unsaved edit in the review would ask to be saved when its tab
            // closes, and saving it would recreate the change. Revert it first.
            await this.revertUnsaved(record);
            await this.store.removePending(record.id);
            this.stale.delete(record.id);
        }

        await this.refresh();

        for (const record of records) {
            await this.tidyUp(record, startedHere.get(record.id) ?? false);
        }
    }

    private async revertUnsaved(record: PendingRecord): Promise<void> {
        const dirty = vscode.workspace.textDocuments.find(d => d.isDirty && d.uri.toString() === pendingUri(record).toString());

        if (!dirty) {
            return;
        }

        try {
            await vscode.window.showTextDocument(dirty, { preview: false });
            await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        }
        catch (error) {
            console.error("Magnus: could not revert an unsaved review", error);
        }
    }

    // #endregion

    // #region Push All and Discard All

    /** Every server this window knows, so a name can tell production from a sandbox on the same domain. */
    private knownServers(): string[] {
        return [...new Set([...this.context.globalState.get<string[]>("KnownServers", []), ...this.records.map(r => r.serverUrl)].map(normalizeServer))];
    }

    /**
     * What a Push All or Discard All applies to: the server or group row it
     * was chosen on, or, from the Command Palette, a server with pending
     * changes, asking which when there is more than one.
     */
    private async batchScope(node: PendingNode | undefined, verb: "Push" | "Discard"): Promise<BatchScope | undefined> {
        if (node) {
            if (node.kind === "server") {
                return { serverUrl: node.serverUrl };
            }
            if (node.kind === "group") {
                return { serverUrl: node.serverUrl, group: { key: node.key, label: node.label } };
            }
            return undefined;
        }

        const servers = [...new Set(this.records.map(r => r.serverUrl))].sort();

        if (servers.length === 0) {
            flash("Magnus: nothing is pending.");
            return undefined;
        }
        if (servers.length === 1) {
            return { serverUrl: servers[0] };
        }

        const pick = await vscode.window.showQuickPick(
            servers.map(serverUrl => ({ label: hostOf(serverUrl), description: `${this.records.filter(r => r.serverUrl === serverUrl).length} pending`, serverUrl })),
            { placeHolder: `${verb} all pending changes for which server?` }
        );

        return pick ? { serverUrl: pick.serverUrl } : undefined;
    }

    private async pushAllCommand(node?: PendingNode): Promise<void> {
        const scope = await this.batchScope(node, "Push");

        if (!scope) {
            return;
        }

        const plan = planBatch(this.records, scope);

        if (plan.length === 0) {
            flash("Magnus: nothing is pending there.");
            return;
        }

        const serverName = serverDisplayName(scope.serverUrl, this.knownServers());

        // Push is the only choice offered, so it is the dialog's first button
        // and Enter takes it. Escape and Cancel push nothing.
        const text: ConfirmText = pushAllConfirm(scope, serverName, plan.map(item => item.line));
        const push: vscode.MessageItem = { title: text.confirm };
        const choice = await vscode.window.showWarningMessage(text.message, { modal: true, detail: text.detail || undefined }, push);

        if (choice !== push) {
            return;
        }

        await this.runBatchPush(plan.map(item => item.record));
    }

    /**
     * Push a batch one file at a time, each with the same check as a single
     * push. A file that changed on the server is skipped and stays pending;
     * a push that fails stops the rest. Quiet when it all went live.
     */
    private async runBatchPush(records: PendingRecord[]): Promise<void> {
        const focused = vscode.window.activeTextEditor?.document.uri;
        const startedHere = new Map(records.map(r => [r.id, this.isShowing(r, focused)]));

        const outcome: BatchOutcome<PendingRecord, UndoRecord> = await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () =>
            vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Magnus: pushing" }, progress =>
                runBatch<PendingRecord, UndoRecord>(
                    records,
                    async record => {
                        const { result, undo, storedDifferently } = await this.pushOne(record, false);

                        return result === "pushed" ? { kind: "pushed", undo, storedDifferently } : { kind: result };
                    },
                    (_record, index) => progress.report({ message: `${index + 1} of ${records.length}` })
                )));

        await this.refresh();

        for (const record of [...outcome.pushed.map(each => each.record), ...outcome.alreadyLive]) {
            await this.tidyUp(record, startedHere.get(record.id) ?? false);
        }

        const undos = outcome.pushed.flatMap(each => each.undo ? [each.undo] : []);
        const live = liveCount(outcome);

        // No message when all went live: the rows move to Recently Pushed. The
        // batch is remembered for "Undo the Last Push All".
        if (undos.length > 0) {
            this.recent.rememberBatch(undos);
            this.recent.scheduleReload();
        }

        if (!batchHasProblems(outcome)) {
            return;
        }

        // One notification for everything that did not go live. Review opens
        // the first file that changed on the server, beside the pending change.
        const review = "Review";
        const message = batchProblemMessage(outcome, nameOf);
        const shown = outcome.stale.length > 0 ? vscode.window.showWarningMessage(message, review) : vscode.window.showWarningMessage(message);
        const first = outcome.stale[0];

        shown.then(choice => {
            if (choice === review && first) {
                this.openDiff(first, false).catch(error => console.error("Magnus: could not open the comparison", error));
            }
        }, () => undefined);
    }

    private async discardAllCommand(node?: PendingNode): Promise<void> {
        const scope = await this.batchScope(node, "Discard");

        if (!scope) {
            return;
        }

        const plan = planBatch(this.records, scope);

        if (plan.length === 0) {
            flash("Magnus: nothing is pending there.");
            return;
        }

        const serverName = serverDisplayName(scope.serverUrl, this.knownServers());
        const text: ConfirmText = discardAllConfirm(scope, serverName, plan.map(item => item.line));

        // Keeping the changes comes first, so it is the one Enter takes, as in
        // the single Discard. Escape also keeps them.
        const keep: vscode.MessageItem = { title: text.cancel ?? "Keep My Changes" };
        const discard: vscode.MessageItem = { title: text.confirm };
        const choice = await vscode.window.showWarningMessage(text.message, { modal: true, detail: text.detail || undefined }, keep, discard);

        if (choice !== discard) {
            return;
        }

        const records = plan.map(item => item.record);

        await this.discardRecords(records);
    }

    // #endregion

    // #region Show in the Servers list

    /** Expand the Servers list down to a pending change's file and select it. */
    private async showInServersCommand(node?: PendingNode | vscode.Uri): Promise<void> {
        const isTreeGroup = node !== undefined && !(node instanceof vscode.Uri) && node.kind !== "change";
        let [record] = isTreeGroup ? [] : this.targets(node);

        if (!record) {
            vscode.window.showInformationMessage("Choose a pending change in the Magnus Pending view first.");
            return;
        }

        // A change whose place is not known yet may be repairable now, from
        // what the tree has loaded since. Otherwise say how to teach Magnus.
        if (!hasKnownPlace(record)) {
            const id = record.id;

            try {
                await this.refresh();
            }
            catch (error) {
                console.error("Magnus: could not refresh pending changes", error);
            }

            record = this.records.find(r => r.id === id) ?? record;

            if (!hasKnownPlace(record)) {
                vscode.window.showInformationMessage(unknownPlaceMessage(nameOf(record)));
                return;
            }
        }

        try {
            const missing = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: "Magnus: finding the file in the Servers list" },
                () => this.tree.revealByDisplayPath(record.serverUrl, record.displayPath)
            );

            if (missing !== null) {
                vscode.window.showWarningMessage(notFoundInServersMessage(missing));
            }
        }
        catch (error) {
            vscode.window.showErrorMessage(`Magnus could not show ${nameOf(record)} in the Servers list: ${errorText(error)}`);
        }
    }

    // #endregion

    // #region Mode

    private async setModeCommand(node?: ServerNode): Promise<void> {
        let serverUrl = node?.kind === "server" ? node.serverUrl : undefined;

        if (!serverUrl) {
            const servers = this.context.globalState.get<string[]>("KnownServers", []).map(normalizeServer);
            const pick = await vscode.window.showQuickPick(
                servers.map(server => ({ label: hostOf(server), description: this.modes.get(server) === "direct" ? "Direct mode" : "Review mode", server })),
                { placeHolder: "Which server?" }
            );

            serverUrl = pick?.server;
        }
        if (!serverUrl) {
            return;
        }

        const current = this.modes.get(serverUrl) ?? await this.store.getMode(serverUrl);
        const pick = await vscode.window.showQuickPick([
            { label: "Review mode", description: current === "propose" ? "current" : "", detail: "Your saves and changes from AI agents wait as pending changes in the Pending list until you push them.", mode: "propose" as ServerMode },
            { label: "Direct mode", description: current === "direct" ? "current" : "", detail: "Your saves and changes from AI agents go live on the server at once, with no review.", mode: "direct" as ServerMode }
        ], { placeHolder: `Mode for ${hostOf(serverUrl)}` });

        if (!pick || pick.mode === current) {
            return;
        }

        if (pick.mode === "direct") {
            const turnOn = "Turn On Direct Mode";
            const choice = await vscode.window.showWarningMessage(
                `Turn on direct mode for ${hostOf(serverUrl)}?`,
                { modal: true, detail: "Every save, yours or an AI agent's, will go live on this server at once. Direct mode stays on until you turn it off." },
                turnOn
            );

            if (choice !== turnOn) {
                return;
            }
        }

        await this.store.setMode(serverUrl, pick.mode);
        await this.refresh();
    }

    // #endregion
}

/** The parts of VS Code's MCP API that Magnus uses. VS Code 1.69 has none of it. */
type McpApi = {
    register(id: string, provider: { provideMcpServerDefinitions(): unknown[] }): vscode.Disposable;
    stdioDefinition(label: string, command: string, args: string[], env: Record<string, string>, version?: string): unknown;
};

/** VS Code's MCP API, or null when this version of VS Code does not have it. */
function mcpApi(): McpApi | null {
    const lm = (vscode as unknown as { lm?: { registerMcpServerDefinitionProvider?: unknown } }).lm;
    const register = lm?.registerMcpServerDefinitionProvider;
    const Definition = (vscode as unknown as Record<string, unknown>)["McpStdioServerDefinition"];

    if (typeof register !== "function" || typeof Definition !== "function") {
        return null;
    }

    type DefinitionClass = new (label: string, command: string, args: string[], env: Record<string, string>, version?: string) => unknown;

    return {
        register: (id, provider) => (register as McpApi["register"]).call(lm, id, provider),
        stdioDefinition: (label, command, args, env, version) => new (Definition as DefinitionClass)(label, command, args, env, version)
    };
}

/** What other features can follow about pending changes. */
export interface IPendingChanges {
    /** Fired with the server URL each time a pending change is pushed to the server. */
    onDidPush: vscode.Event<string>;
    /** Fired with the server URL each time a session with that server is established in this window. */
    onDidConnect: vscode.Event<string>;
}

/** Wire pending changes into the extension. */
export function registerPendingChanges(context: vscode.ExtensionContext, api: Api, tree: MagnusTreeDataProvider): IPendingChanges {
    const feature = new PendingFeature(context, api, tree, new PendingStore());

    feature.start().catch(error => {
        console.error("Magnus: pending changes failed to start", error);
        vscode.window.showErrorMessage(`Magnus pending changes could not start: ${error instanceof Error ? error.message : String(error)}`);
    });

    return { onDidPush: feature.onDidPush, onDidConnect: feature.onDidConnect };
}
