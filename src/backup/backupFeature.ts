/**
 * Backup to GitHub in VS Code.
 *
 * The Rock server is the source. The repository is a copy further down the
 * chain, a snapshot that nobody edits to change the server. Commits go
 * straight to GitHub through its API; nothing is written to this computer
 * except the small setup file in the shared store.
 *
 * Every decision lives in `core/backup/` and is tested there. This file asks
 * the person, reads the server through the existing API, shows progress, and
 * says what happened.
 */

import { randomBytes } from "crypto";
import * as vscode from "vscode";
import { Api } from "../api";
import { normalizeServer } from "../core/itemUris";
import { PendingStore } from "../core/pendingStore";
import type { IStampObservation } from "../pollDecisions";
import {
    afterBackgroundFailure,
    afterBackgroundSuccess,
    backupChoiceChanges,
    backupChoices,
    backupKindLabel,
    backupRowNote,
    backgroundFailingMessage,
    backgroundRecoveredStatus,
    BackupCancelled,
    backupErrorMessage,
    BackupQueue,
    BackupResult,
    busyMessage,
    checkBusyStatus,
    checkIntervalMs,
    checkVerdict,
    CHOICE_NOTHING_FOUND_MESSAGE,
    CHOICE_PLACEHOLDER,
    choiceAppliedStatus,
    choiceDescription,
    choiceLabel,
    choiceTitle,
    clearReport,
    commitWebUrl,
    committedMessage,
    confirmationDetail,
    confirmationQuestion,
    conflictsMessage,
    conflictSituation,
    DEFAULT_CHECK_MINUTES,
    emptyRepositoryMessage,
    FetchChildren,
    findBackupCandidates,
    findRoot,
    findSetup,
    firstBackupNeedsReviewMessage,
    folderPrompt,
    folderTakenBy,
    folderTakenMessage,
    forgetReports,
    FRESH_WATCH,
    gitHubErrorMessage,
    GitHubClient,
    GitHubError,
    IBackupChoice,
    IBackupConflict,
    IBackupPlan,
    IBackupProgress,
    IBackupRoot,
    IBackupServerSetup,
    IBackupSourceEntry,
    IBackupTarget,
    IGitHubBranch,
    IGitHubRepository,
    isBackupRootUri,
    itemNeedsRun,
    IWatchState,
    listRootFiles,
    locateRoot,
    lockDecision,
    lockTtlMs,
    markStreakTold,
    missingSituation,
    needsReviewMessage,
    normalizeBaseFolder,
    NOT_SIGNED_IN_NOTE,
    NOTHING_SET_UP_MESSAGE,
    noteReport,
    otherServerMessage,
    pageUnits,
    parseCheckLock,
    parseRepositoryInput,
    protectedBranchMessage,
    queuedReads,
    queueKey,
    quietPeriodMs,
    longestWaitMs,
    pushWaitMs,
    ReportKind,
    ReportMemory,
    retryOnActivity,
    reviewSituation,
    rootMissingMessage,
    runBackup,
    sameSegments,
    scopeLabel,
    serializeCheckLock,
    serverHost,
    shouldTellStreak,
    StampAnswer,
    START_CHECK_DELAY_MS,
    STOP_CHOICE_BUTTON,
    stopChoiceDetail,
    stopChoiceQuestion,
    stopConfirmation,
    stoppedMessage,
    suggestBaseFolderFor,
    TRY_AGAIN,
    unlistedMessage,
    UP_TO_DATE_MESSAGE,
    withBackedUp,
    withoutRoot,
    withRoot,
    withSetup,
    withTarget
} from "../core/backup";
import { appendCheckLog, checkLogEntry, checkLogLine, describeCheckFailure, ICheckFailure, parseCheckLog, serializeCheckLog } from "../core/backup/checkFailures";
import { MagnusTreeDataProvider } from "../magnusTreeDataProvider";
import { IPendingChanges } from "../pending/pendingFeature";

const STATUS_MESSAGE_MS = 5000;
const GITHUB_PROVIDER = "github";
const GITHUB_SCOPES = ["repo"];
const MARK_CAN_BACK_UP = "canBackUp_";
const MARK_BACKED_UP = "isBackedUp_";
/** The URI schemes of files opened from a Rock server in the Servers list. */
const MAGNUS_SCHEMES = new Set(["ttmagnus", "ttmagnuss"]);
/** Steps after which stopping would leave work half done on GitHub's side. */
const CANCELLABLE_STEPS = new Set<IBackupProgress["step"]>(["reading-github", "reading-server", "planning", "retrying"]);

/**
 * `manual`: a person asked; it may prompt. `automatic`: after a push. `background`:
 * the periodic or start-up check. Neither of the last two ever prompts.
 */
type RunMode = "manual" | "automatic" | "background";

/** How a queued run ended, for the background back-off. */
type RunStatus =
    | { kind: "finished"; result: BackupResult | null }
    | { kind: "failed"; error: unknown; target: IBackupTarget }
    | { kind: "skipped" };

type RunRequest = {
    serverUrl: string;
    roots: IBackupRoot[];
    mode: RunMode;
    /** Add the roots to the setup once the run succeeds. Set for an item's first backup. */
    addRoots?: boolean;
    /** The Servers list row to draw again afterwards, when the run came from one. */
    node?: ITreeNode;
};

type LocatedRoot = {
    root: IBackupRoot;
    displaySegments: string[];
    uri: string;
    /** The server's stamp for the item, taken before it was listed. Null when not known. */
    stamp?: IStampObservation | null;
};

/** A brief note in the status bar, for something that simply worked. */
function flash(text: string): void {
    try {
        vscode.window.setStatusBarMessage(text, STATUS_MESSAGE_MS);
    }
    catch (error) {
        console.error("Magnus: could not show a status bar message", error);
    }
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Children of one folder, each listed at most once per run. */
function memoize(fetch: FetchChildren): FetchChildren {
    const cache = new Map<string, ReturnType<FetchChildren>>();

    return uri => {
        const key = uri ?? "";
        let result = cache.get(key);

        if (!result) {
            result = fetch(uri);
            cache.set(key, result);
            result.catch(() => cache.delete(key));
        }
        return result;
    };
}

class BackupFeature implements vscode.Disposable {
    private readonly api: Api;
    private readonly tree: MagnusTreeDataProvider;
    private readonly store: PendingStore;
    private setups: IBackupServerSetup[] = [];
    private readonly timers = new Map<string, NodeJS.Timeout>();
    /** When the first push of the run a server's quiet period is waiting on happened. */
    private readonly firstPushAt = new Map<string, number>();
    private readonly queue = new BackupQueue();
    /** Servers with an automatic run already waiting in the queue, so pushes in a burst start one run. */
    private readonly waitingAutomatic = new Set<string>();
    private disposed = false;
    private markersRegistration: vscode.Disposable | undefined;
    /** Servers with a Rock session in this window. Background checks never sign in themselves. */
    private readonly sessions = new Set<string>();
    /** Servers whose start-up check is scheduled or done in this window. */
    private readonly startChecked = new Set<string>();
    private readonly startTimers = new Map<string, NodeJS.Timeout>();
    private checkTimer: NodeJS.Timeout | undefined;
    private readonly watch = new Map<string, IWatchState>();
    /** Servers with a background check under way, so a tick and a retry never overlap. */
    private readonly checking = new Set<string>();
    private reported: ReportMemory = new Map();
    /** When the person last did something with Magnus in this window, for telling them about failed checks. */
    private lastActivityAt: number | null = null;
    /** Names this window in the cross-window check lock. */
    private readonly windowId = randomBytes(8).toString("hex");
    /** Servers whose check lock this window wrote, to release on close. */
    private readonly heldLocks = new Set<string>();
    /** Drawn rows that can be backed up, by server and display names, so they can be drawn again when their setup changes. */
    private readonly rootRows = new Map<string, ITreeNode>();

    public constructor(api: Api, tree: MagnusTreeDataProvider, store: PendingStore) {
        this.api = api;
        this.tree = tree;
        this.store = store;
    }

    public register(context: vscode.ExtensionContext, pending: IPendingChanges): void {
        this.markersRegistration = this.tree.addContextMarkers(node => this.markers(node));
        this.tree.describeBackup = node => this.describe(node);

        context.subscriptions.push(
            this,
            vscode.commands.registerCommand("magnus.backup.backUpItem", (node?: ITreeNode) => {
                this.noteUserActivity({ retry: false });
                return this.backUpItemCommand(node);
            }),
            vscode.commands.registerCommand("magnus.backup.backUpNow", (node?: ITreeNode) => {
                this.noteUserActivity({ retry: false });
                return this.backUpNowCommand(node);
            }),
            vscode.commands.registerCommand("magnus.backup.settings", () => {
                this.noteUserActivity();
                return this.settingsCommand();
            }),
            vscode.commands.registerCommand("magnus.backup.stopItem", (node?: ITreeNode) => {
                this.noteUserActivity();
                return this.stopItemCommand(node);
            }),
            vscode.commands.registerCommand("magnus.backup.choose", (node?: ITreeNode) => {
                this.noteUserActivity({ retry: false });
                return this.chooseCommand(node);
            }),
            pending.onDidPush(serverUrl => {
                this.noteUserActivity();
                void this.afterPush(serverUrl);
            }),
            pending.onDidConnect(serverUrl => this.onConnected(serverUrl)),
            vscode.window.onDidChangeActiveTextEditor(editor => {
                if (editor && MAGNUS_SCHEMES.has(editor.document.uri.scheme)) {
                    this.noteUserActivity();
                }
            }),
            vscode.workspace.onDidSaveTextDocument(document => {
                if (MAGNUS_SCHEMES.has(document.uri.scheme)) {
                    this.noteUserActivity();
                }
            }),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration("magnus.backup.checkMinutes")) {
                    this.restartCheckTimer();
                }
            }),
            vscode.window.onDidChangeWindowState(state => {
                if (state.focused) {
                    void this.reloadSetups();
                    // Coming back to a window showing a Magnus file is using Magnus.
                    if (MAGNUS_SCHEMES.has(vscode.window.activeTextEditor?.document.uri.scheme ?? "")) {
                        this.noteUserActivity();
                    }
                }
            })
        );

        this.restartCheckTimer();

        // Rows drawn before the setup loaded get their markers now. Only
        // when something is backed up, because a repaint reloads open rows.
        void this.reloadSetups().then(setups => {
            if (setups.some(s => s.roots.length > 0)) {
                this.tree.repaint();
            }
        });
    }

    public dispose(): void {
        this.disposed = true;
        for (const timer of [...this.timers.values(), ...this.startTimers.values()]) {
            clearTimeout(timer);
        }
        this.timers.clear();
        this.startTimers.clear();
        if (this.checkTimer) {
            clearInterval(this.checkTimer);
            this.checkTimer = undefined;
        }
        for (const server of this.heldLocks) {
            void this.releaseCheckLock(server);
        }
        this.heldLocks.clear();
        this.markersRegistration?.dispose();
        this.markersRegistration = undefined;
        this.tree.describeBackup = undefined;
        this.rootRows.clear();
    }

    // #region Setup

    private async reloadSetups(): Promise<IBackupServerSetup[]> {
        try {
            this.setups = await this.store.readBackupSetups();
        }
        catch (error) {
            console.error("Magnus: could not read the backup setup", error);
        }
        return this.setups;
    }

    /** Change one server's setup, starting from what is on disk now. */
    private async updateSetup(serverUrl: string, change: (setup: IBackupServerSetup) => IBackupServerSetup): Promise<void> {
        const setups = await this.reloadSetups();
        const setup = findSetup(setups, serverUrl);

        if (!setup) {
            return;
        }

        this.setups = withSetup(setups, change(setup));
        await this.store.saveBackupSetups(this.setups);
    }

    /** The menu markers for a Servers list row, from the setup in memory. */
    private markers(node: ITreeNode): string {
        if (node.isServer || !node.itemDescriptor.isFolder || !isBackupRootUri(node.itemDescriptor.uri)) {
            return "";
        }

        const root = findRoot(findSetup(this.setups, node.serverUrl), this.tree.getDisplaySegments(node), node.itemDescriptor.uri);

        return root ? `${MARK_CAN_BACK_UP}${MARK_BACKED_UP}` : MARK_CAN_BACK_UP;
    }

    /** The grey words and tooltip for a backed up row, from the setup in memory. */
    private describe(node: ITreeNode): { description: string; tooltip: string } | undefined {
        if (node.isServer || !node.itemDescriptor.isFolder || !isBackupRootUri(node.itemDescriptor.uri)) {
            return undefined;
        }

        const segments = this.tree.getDisplaySegments(node);

        if (segments) {
            this.rootRows.set(this.rowKey(node.serverUrl, segments), node);
        }

        const setup = findSetup(this.setups, node.serverUrl);
        const root = findRoot(setup, segments, node.itemDescriptor.uri);

        return setup && root ? backupRowNote(setup, root.backedUpAt) : undefined;
    }

    private rowKey(serverUrl: string, segments: readonly string[]): string {
        return `${normalizeServer(serverUrl)}\n${segments.join("\n")}`;
    }

    /** Draw again the rows of these items, where they are drawn. */
    private repaintRows(serverUrl: string, segmentsList: readonly (readonly string[])[]): void {
        for (const segments of segmentsList) {
            const node = this.rootRows.get(this.rowKey(serverUrl, segments));

            if (node) {
                this.tree.repaint(node);
            }
        }
    }

    /**
     * The GitHub sign-in, asked of VS Code on every run and never stored.
     * Undefined when there is none, or the person closed the sign-in.
     */
    private async signIn(mode: RunMode): Promise<vscode.AuthenticationSession | undefined> {
        try {
            // An automatic or background run never prompts and never puts a sign-in
            // badge on the Accounts menu: `silent` is `createIfNone: false` without the badge.
            return mode === "manual"
                ? await vscode.authentication.getSession(GITHUB_PROVIDER, GITHUB_SCOPES, { createIfNone: true })
                : await vscode.authentication.getSession(GITHUB_PROVIDER, GITHUB_SCOPES, { silent: true });
        }
        catch (error) {
            // Closing the sign-in lands here too, and needs no message.
            console.warn("Magnus: no GitHub sign-in for the backup", error);
            return undefined;
        }
    }

    /** Ask where a server's backup goes. Undefined when the person stops. */
    private async chooseTarget(client: GitHubClient, serverUrl: string, current?: IBackupTarget): Promise<IBackupTarget | undefined> {
        const title = `Back Up ${serverHost(serverUrl)} to GitHub`;
        type RepoItem = vscode.QuickPickItem & { repository?: IGitHubRepository; typeIt?: true };
        const isCurrent = (r: IGitHubRepository): boolean => !!current && r.owner.toLowerCase() === current.owner.toLowerCase() && r.name.toLowerCase() === current.repo.toLowerCase();
        let failed: unknown = null;
        const items = (async (): Promise<RepoItem[]> => {
            let repositories: IGitHubRepository[] = [];

            try {
                repositories = await client.listPushableRepositories();
            }
            catch (error) {
                failed = error;
            }

            const ordered = [...repositories.filter(isCurrent), ...repositories.filter(r => !isCurrent(r))];

            return [
                ...ordered.map(r => ({
                    label: r.fullName,
                    description: [r.private ? "private" : "public", isCurrent(r) ? "where backups go now" : ""].filter(Boolean).join(", "),
                    repository: r
                })),
                { label: "Type a repository name", description: "owner/name", typeIt: true as const }
            ];
        })();

        const picked = await vscode.window.showQuickPick(items, {
            title,
            placeHolder: "Choose the GitHub repository to keep the backup in. Only repositories you can push to are listed.",
            matchOnDescription: true,
            ignoreFocusOut: true
        });

        if (failed) {
            vscode.window.showWarningMessage(`Magnus could not list your repositories: ${errorText(failed)} You can still type a repository name.`);
        }
        if (!picked) {
            return undefined;
        }

        let owner: string;
        let repo: string;

        if (picked.repository) {
            owner = picked.repository.owner;
            repo = picked.repository.name;
        }
        else {
            const typed = await vscode.window.showInputBox({
                title,
                prompt: "Type the repository as owner/name, for example my-church/rock-backup.",
                value: current ? `${current.owner}/${current.repo}` : "",
                ignoreFocusOut: true,
                validateInput: value => parseRepositoryInput(value)
                    ? undefined
                    : "Type the owner and the repository name with a slash between them, for example my-church/rock-backup."
            });
            const parsed = typed === undefined ? null : parseRepositoryInput(typed);

            if (!parsed) {
                return undefined;
            }
            owner = parsed.owner;
            repo = parsed.repo;
        }

        const sameRepository = !!current && current.owner.toLowerCase() === owner.toLowerCase() && current.repo.toLowerCase() === repo.toLowerCase();
        const branch = await this.chooseBranch(client, title, owner, repo, picked.repository?.defaultBranch, sameRepository ? current?.branch : undefined);

        if (!branch) {
            return undefined;
        }

        const others = await this.reloadSetups();
        const suggestion = suggestBaseFolderFor(serverUrl, { owner, repo, branch }, others);
        // Two servers in one folder would overwrite each other's backups.
        const taken = (setups: readonly IBackupServerSetup[], baseFolder: string): string | undefined => {
            const other = folderTakenBy(setups, serverUrl, { owner, repo, branch, baseFolder });

            return other ? folderTakenMessage(other.serverUrl, normalizeBaseFolder(baseFolder), suggestion) : undefined;
        };
        const folder = await vscode.window.showInputBox({
            title,
            prompt: folderPrompt(serverUrl),
            value: current && !taken(others, current.baseFolder) ? current.baseFolder : suggestion,
            ignoreFocusOut: true,
            validateInput: value => {
                try {
                    normalizeBaseFolder(value);
                }
                catch (error) {
                    return errorText(error);
                }
                return taken(others, value);
            }
        });

        if (folder === undefined) {
            return undefined;
        }

        // Another window may have set up a server since the folder was asked.
        const stillTaken = taken(await this.reloadSetups(), folder);

        if (stillTaken) {
            vscode.window.showErrorMessage(stillTaken);
            return undefined;
        }

        return { owner, repo, branch, baseFolder: normalizeBaseFolder(folder) };
    }

    /** Pick a branch: the current one first when there is one, else the default branch. */
    private async chooseBranch(client: GitHubClient, title: string, owner: string, repo: string, defaultBranch?: string, currentBranch?: string): Promise<string | undefined> {
        let branches: IGitHubBranch[];

        try {
            branches = await client.listBranches(owner, repo);
        }
        catch (error) {
            vscode.window.showErrorMessage(error instanceof GitHubError
                ? gitHubErrorMessage(error, { owner, repo, branch: currentBranch ?? defaultBranch ?? "main", baseFolder: "" })
                : `Magnus could not list the branches of ${owner}/${repo}: ${errorText(error)}`);
            return undefined;
        }

        if (branches.length === 0) {
            vscode.window.showErrorMessage(emptyRepositoryMessage(owner, repo));
            return undefined;
        }

        const first = branches.find(b => b.name === currentBranch)
            ?? branches.find(b => b.name === defaultBranch)
            ?? branches.find(b => b.name === "main")
            ?? branches.find(b => b.name === "master");
        const ordered = first ? [first, ...branches.filter(b => b !== first)] : branches;

        while (true) {
            const picked = await vscode.window.showQuickPick(
                ordered.map(b => ({
                    label: b.name,
                    description: [
                        b.name === currentBranch ? "where backups go now" : "",
                        b.name === defaultBranch ? "default branch" : "",
                        b.protected ? "protected" : ""
                    ].filter(Boolean).join(", "),
                    branch: b
                })),
                { title, placeHolder: `Choose the branch of ${owner}/${repo} the backup commits to.`, ignoreFocusOut: true }
            );

            if (!picked) {
                return undefined;
            }
            if (!picked.branch.protected) {
                return picked.branch.name;
            }

            const keep = "Keep This Branch";
            const answer = await vscode.window.showWarningMessage(protectedBranchMessage(picked.branch.name), { modal: true }, keep, "Pick Another Branch");

            if (answer === keep) {
                return picked.branch.name;
            }
            if (answer === undefined) {
                return undefined;
            }
        }
    }

    // #endregion

    // #region Commands

    private async backUpItemCommand(node?: ITreeNode): Promise<void> {
        if (!node || node.isServer || !node.itemDescriptor.isFolder || !isBackupRootUri(node.itemDescriptor.uri)) {
            vscode.window.showInformationMessage("Right-click a mobile app, theme or similar item in the Servers list and choose Back Up to GitHub.");
            return;
        }

        const segments = this.tree.getDisplaySegments(node);

        if (!segments || segments.length === 0) {
            vscode.window.showErrorMessage("Magnus could not work out where this item sits in the Servers list. Refresh the server and try again.");
            return;
        }

        let setup = findSetup(await this.reloadSetups(), node.serverUrl);

        if (!setup) {
            const session = await this.signIn("manual");

            if (!session) {
                return;
            }

            const target = await this.chooseTarget(new GitHubClient(session.accessToken), node.serverUrl);

            if (!target) {
                return;
            }

            setup = { serverUrl: node.serverUrl, ...target, roots: [] };
            this.setups = withSetup(await this.reloadSetups(), setup);
            await this.store.saveBackupSetups(this.setups);
        }

        const existing = findRoot(setup, segments, node.itemDescriptor.uri);
        const root: IBackupRoot = existing ?? { displaySegments: segments, uri: node.itemDescriptor.uri ?? null, backedUpAt: null };

        await this.request({ serverUrl: node.serverUrl, roots: [root], mode: "manual", addRoots: !existing, node });
    }

    private async backUpNowCommand(node?: ITreeNode): Promise<void> {
        const setups = await this.reloadSetups();

        if (node && !node.isServer) {
            const setup = findSetup(setups, node.serverUrl);
            const root = findRoot(setup, this.tree.getDisplaySegments(node), node.itemDescriptor.uri);

            if (setup && root) {
                await this.request({ serverUrl: setup.serverUrl, roots: [root], mode: "manual", node });
                return;
            }
        }

        const setup = await this.pickServer(setups.filter(s => s.roots.length > 0), "Choose which server to back up now.");

        if (setup) {
            await this.request({ serverUrl: setup.serverUrl, roots: setup.roots, mode: "manual" });
        }
    }

    private async settingsCommand(): Promise<void> {
        const setup = await this.pickServer(await this.reloadSetups(), "Choose the server whose backups should go somewhere else.");

        if (!setup) {
            return;
        }

        const session = await this.signIn("manual");

        if (!session) {
            return;
        }

        const target = await this.chooseTarget(new GitHubClient(session.accessToken), setup.serverUrl, setup);

        if (!target) {
            return;
        }

        await this.updateSetup(setup.serverUrl, s => withTarget(s, target));
        this.tree.repaint();

        const where = target.baseFolder === "" ? "at the top of the repository" : `in the folder ${target.baseFolder}`;

        vscode.window.showInformationMessage(`Backups of ${serverHost(setup.serverUrl)} will go to ${target.owner}/${target.repo} on the branch ${target.branch}, ${where}. The next backup will ask before it commits. Nothing was moved or deleted in the old place.`);
    }

    private async stopItemCommand(node?: ITreeNode): Promise<void> {
        if (!node) {
            return;
        }

        const setup = findSetup(await this.reloadSetups(), node.serverUrl);
        const root = findRoot(setup, this.tree.getDisplaySegments(node), node.itemDescriptor.uri);

        if (!setup || !root) {
            vscode.window.showInformationMessage("This item is not being backed up.");
            return;
        }

        const stop = "Stop Backing Up";
        const answer = await vscode.window.showWarningMessage(stopConfirmation(root.displaySegments, setup), { modal: true }, stop);

        if (answer !== stop) {
            return;
        }

        await this.updateSetup(setup.serverUrl, s => withoutRoot(s, root.displaySegments));
        this.tree.repaint(node);
        vscode.window.showInformationMessage(stoppedMessage(root.displaySegments));
    }

    /**
     * Choose What to Back Up: one list of everything on a server that can be
     * backed up, ticked where it is backed up now. Newly ticked items are
     * added and backed up straight away (a first backup still asks before it
     * commits); unticked items stop being backed up, after one question.
     */
    private async chooseCommand(node?: ITreeNode): Promise<void> {
        const serverUrl = node ? node.serverUrl : await this.pickKnownServer();

        if (!serverUrl) {
            return;
        }

        const chosen = await this.askChoices(serverUrl);

        if (!chosen) {
            return;
        }

        const changes = backupChoiceChanges(chosen.choices, chosen.picked);

        if (changes.add.length === 0 && changes.stop.length === 0) {
            flash(choiceAppliedStatus(changes));
            return;
        }

        let setup = findSetup(await this.reloadSetups(), serverUrl);

        if (!setup) {
            // Nothing backed up yet, so nothing to stop: ask where the backup goes first.
            const session = await this.signIn("manual");

            if (!session) {
                return;
            }

            const target = await this.chooseTarget(new GitHubClient(session.accessToken), serverUrl);

            if (!target) {
                return;
            }

            setup = { serverUrl, ...target, roots: [] };
            this.setups = withSetup(await this.reloadSetups(), setup);
            await this.store.saveBackupSetups(this.setups);
        }

        if (changes.stop.length > 0) {
            const answer = await vscode.window.showWarningMessage(
                stopChoiceQuestion(changes.stop),
                { modal: true, detail: stopChoiceDetail(changes.stop, changes.add, setup) },
                STOP_CHOICE_BUTTON
            );

            if (answer !== STOP_CHOICE_BUTTON) {
                return;
            }
        }

        await this.updateSetup(serverUrl, s => {
            let next = s;

            for (const root of changes.stop) {
                next = withoutRoot(next, root.displaySegments);
            }
            for (const item of changes.add) {
                next = withRoot(next, item.displaySegments, item.uri);
            }
            return next;
        });

        this.repaintRows(serverUrl, [...changes.stop.map(r => r.displaySegments), ...changes.add.map(a => a.displaySegments)]);
        flash(choiceAppliedStatus(changes));

        const current = findSetup(this.setups, serverUrl);
        const added = current ? current.roots.filter(r => changes.add.some(a => sameSegments(a.displaySegments, r.displaySegments))) : [];

        if (current && added.length > 0) {
            await this.request({ serverUrl: current.serverUrl, roots: added, mode: "manual" });
        }
    }

    /** A server from the Servers list, asking only when there is more than one. */
    private async pickKnownServer(): Promise<string | undefined> {
        const servers = (await this.tree.getChildren()).filter(n => n.isServer);

        if (servers.length === 0) {
            vscode.window.showInformationMessage("Add a Rock server to the Servers list first.");
            return undefined;
        }
        if (servers.length === 1) {
            return servers[0].serverUrl;
        }

        const picked = await vscode.window.showQuickPick(
            servers.map(n => ({ label: serverHost(n.serverUrl), serverUrl: n.serverUrl })),
            { placeHolder: "Choose the server to choose backups for.", ignoreFocusOut: true }
        );

        return picked?.serverUrl;
    }

    /**
     * The list of items to tick, loaded while it is open. Undefined when the
     * person closes it or the server could not be listed.
     */
    private async askChoices(serverUrl: string): Promise<{ choices: IBackupChoice[]; picked: Set<string> } | undefined> {
        type ChoiceItem = vscode.QuickPickItem & { key?: string };
        const pick = vscode.window.createQuickPick<ChoiceItem>();

        pick.title = choiceTitle(serverUrl);
        pick.placeholder = CHOICE_PLACEHOLDER;
        pick.canSelectMany = true;
        pick.ignoreFocusOut = true;
        pick.matchOnDescription = true;
        pick.busy = true;
        pick.enabled = false;

        const closed = new Promise<boolean>(resolve => {
            pick.onDidAccept(() => resolve(true));
            pick.onDidHide(() => resolve(false));
        });

        pick.show();

        try {
            let choices: IBackupChoice[];

            try {
                const fetch: FetchChildren = uri => this.api.getChildItems(serverUrl, uri);
                const [found, setups] = await Promise.all([findBackupCandidates(fetch), this.reloadSetups()]);

                choices = backupChoices(found.candidates, findSetup(setups, serverUrl));

                if (found.unlisted.length > 0) {
                    vscode.window.showWarningMessage(unlistedMessage(serverUrl, found.unlisted));
                }
            }
            catch (error) {
                vscode.window.showErrorMessage(`Magnus could not list the items on ${serverHost(serverUrl)}: ${errorText(error)}`);
                return undefined;
            }

            if (choices.length === 0) {
                vscode.window.showInformationMessage(CHOICE_NOTHING_FOUND_MESSAGE);
                return undefined;
            }

            const separator = (vscode.QuickPickItemKind as typeof vscode.QuickPickItemKind | undefined)?.Separator;
            const items: ChoiceItem[] = [];
            let group: string | null = null;

            for (const choice of choices) {
                if (separator !== undefined && choice.kind !== group) {
                    items.push({ label: backupKindLabel(choice.kind), kind: separator });
                }
                group = choice.kind;
                items.push({ label: choiceLabel(choice), description: choiceDescription(choice), key: choice.key });
            }

            pick.items = items;
            pick.selectedItems = items.filter(i => i.key !== undefined && choices.some(c => c.key === i.key && c.picked));
            pick.busy = false;
            pick.enabled = true;

            if (!await closed) {
                return undefined;
            }

            return { choices, picked: new Set(pick.selectedItems.flatMap(i => (i.key === undefined ? [] : [i.key]))) };
        }
        finally {
            pick.dispose();
        }
    }

    /** One server from a list, asking only when there is more than one. */
    private async pickServer(setups: IBackupServerSetup[], placeHolder: string): Promise<IBackupServerSetup | undefined> {
        if (setups.length === 0) {
            vscode.window.showInformationMessage(NOTHING_SET_UP_MESSAGE);
            return undefined;
        }
        if (setups.length === 1) {
            return setups[0];
        }

        const picked = await vscode.window.showQuickPick(
            setups.map(s => ({
                label: serverHost(s.serverUrl),
                description: `${s.owner}/${s.repo}, branch ${s.branch}`,
                detail: s.roots.length === 1 ? `1 item: ${scopeLabel([s.roots[0].displaySegments])}` : `${s.roots.length} items`,
                setup: s
            })),
            { placeHolder, ignoreFocusOut: true }
        );

        return picked?.setup;
    }

    // #endregion

    // #region Automatic runs

    /** After a push, start or restart the quiet period for that server, if it is backed up. */
    private async afterPush(serverUrl: string): Promise<void> {
        if (this.disposed) {
            return;
        }

        const setup = findSetup(await this.reloadSetups(), serverUrl);

        if (!setup || setup.roots.length === 0 || this.disposed) {
            return;
        }

        const key = normalizeServer(serverUrl);
        const previous = this.timers.get(key);

        if (previous) {
            clearTimeout(previous);
        }

        // Each push restarts the quiet period, so a run of pushes becomes one
        // commit, but the first push of the run never waits past the longest wait.
        const settings = vscode.workspace.getConfiguration("magnus.backup");
        const now = Date.now();
        const first = this.firstPushAt.get(key) ?? now;

        this.firstPushAt.set(key, first);

        const wait = pushWaitMs(first, now, quietPeriodMs(settings.get("quietMinutes")), longestWaitMs(settings.get("longestWaitMinutes")));

        this.timers.set(key, setTimeout(() => {
            this.timers.delete(key);
            this.firstPushAt.delete(key);
            void this.automaticRun(serverUrl);
        }, wait));
    }

    private async automaticRun(serverUrl: string): Promise<void> {
        if (this.disposed) {
            return;
        }

        const setup = findSetup(await this.reloadSetups(), serverUrl);

        if (setup && setup.roots.length > 0) {
            const status = await this.request({ serverUrl: setup.serverUrl, roots: setup.roots, mode: "automatic" });

            // The wait after a push can end hours later, with the lid closed or on
            // another network. A failure then is handled like a failed background
            // check: logged, retried quietly, and told only to a person at work.
            // The pushes stay in the journal, so the next run that works commits them.
            if (status.kind === "failed") {
                const retryAt = status.error instanceof GitHubError ? status.error.retryAt : undefined;

                await this.checkFailed(setup.serverUrl, describeCheckFailure(status.error), this.checkInterval(), retryAt, false);
            }
            else if (status.kind === "finished") {
                this.checkSucceeded(setup.serverUrl, false);
            }
        }
    }

    // #endregion

    // #region Background checks

    /** The periodic interval from the setting, or null when the periodic check is off. */
    private checkInterval(): number | null {
        return checkIntervalMs(vscode.workspace.getConfiguration("magnus.backup").get("checkMinutes"));
    }

    private restartCheckTimer(): void {
        if (this.checkTimer) {
            clearInterval(this.checkTimer);
            this.checkTimer = undefined;
        }

        const interval = this.checkInterval();

        if (this.disposed || interval === null) {
            return;
        }

        this.checkTimer = setInterval(() => void this.tick(), interval);
    }

    /** A Rock session appeared: the first one for a server schedules its start-up check. */
    private onConnected(serverUrl: string): void {
        const server = normalizeServer(serverUrl);

        this.sessions.add(server);

        if (this.disposed || this.startChecked.has(server)) {
            return;
        }

        this.startChecked.add(server);
        this.startTimers.set(server, setTimeout(() => {
            this.startTimers.delete(server);
            void this.backgroundCheck(serverUrl, "start");
        }, START_CHECK_DELAY_MS));
    }

    private async tick(): Promise<void> {
        if (this.disposed) {
            return;
        }

        for (const setup of await this.reloadSetups()) {
            if (setup.roots.length > 0) {
                void this.backgroundCheck(setup.serverUrl, "tick");
            }
        }
    }

    /**
     * The person did something with Magnus in this window: opened or saved a
     * file from a server, pushed, or used a backup command. A failure streak
     * is mentioned only while this is recent, and during a streak it also
     * retries the check ahead of the back-off, so they hear whether it is
     * still failing now rather than whether it failed while they were away.
     * A backup the person starts reaches the server itself, so it passes
     * `retry: false`.
     */
    public noteUserActivity(options: { retry?: boolean } = {}): void {
        const now = Date.now();

        this.lastActivityAt = now;

        if (this.disposed || options.retry === false) {
            return;
        }
        for (const setup of this.setups) {
            const state = this.watch.get(normalizeServer(setup.serverUrl));

            if (state && setup.roots.length > 0 && retryOnActivity(state, now)) {
                void this.backgroundCheck(setup.serverUrl, "tick", { ignoreBackoff: true });
            }
        }
    }

    /**
     * One background check of a server. The start-up check always compares
     * fingerprints once; a periodic tick first asks for each item's stamp and
     * runs only for items whose stamp moved or could not be told.
     *
     * A failure never stops the checks and never shows a message by itself:
     * it is logged, the next check waits longer, and the person is told once
     * per streak, only while they are using Magnus. `asked` is a person
     * pressing Try Again, who hears the outcome either way.
     */
    private async backgroundCheck(serverUrl: string, kind: "start" | "tick", options: { ignoreBackoff?: boolean; asked?: boolean } = {}): Promise<void> {
        const server = normalizeServer(serverUrl);

        if (this.disposed || this.checking.has(server)) {
            return;
        }

        this.checking.add(server);
        try {
            const setup = findSetup(await this.reloadSetups(), serverUrl);
            const state = this.watch.get(server) ?? FRESH_WATCH;
            const verdict = checkVerdict({
                state,
                now: Date.now(),
                disposed: this.disposed,
                hasSession: this.sessions.has(server),
                hasItems: !!setup && setup.roots.length > 0,
                // A quiet period after a push is waiting: its run will back this server up, and checking now would split the commit.
                busy: !!setup && (this.queue.isBusy(queueKey(setup)) || this.waitingAutomatic.has(server) || (!options.asked && this.timers.has(server))),
                ignoreBackoff: options.ignoreBackoff || options.asked
            });

            if (verdict !== "check" || !setup) {
                if (options.asked && verdict === "busy") {
                    flash(checkBusyStatus(serverUrl));
                }
                return;
            }

            const interval = this.checkInterval();

            if (!await this.mayCheck(setup.serverUrl, interval)) {
                return;
            }

            const changes = kind === "start" ? null : await this.rootsWithChanges(setup.serverUrl, setup.roots);

            if (this.disposed) {
                return;
            }
            if (changes !== null && changes.length === 0) {
                // Every item answered: the server is reachable and nothing changed.
                this.checkSucceeded(setup.serverUrl, options.asked);
                return;
            }

            const status = await this.request({ serverUrl: setup.serverUrl, roots: changes ?? setup.roots, mode: "background" });

            if (status.kind === "finished") {
                this.checkSucceeded(setup.serverUrl, options.asked);
            }
            else if (status.kind === "failed") {
                const retryAt = status.error instanceof GitHubError ? status.error.retryAt : undefined;

                await this.checkFailed(setup.serverUrl, describeCheckFailure(status.error), interval, retryAt, options.asked);
            }
        }
        catch (error) {
            console.error("Magnus: the background backup check failed unexpectedly", error);
        }
        finally {
            this.checking.delete(server);
        }
    }

    private checkSucceeded(serverUrl: string, asked: boolean | undefined): void {
        const server = normalizeServer(serverUrl);
        const wasTold = this.watch.get(server)?.told ?? false;

        this.watch.set(server, afterBackgroundSuccess());

        if (asked || wasTold) {
            flash(backgroundRecoveredStatus(serverUrl));
        }
    }

    /** Log a failed check, push the next one back, and tell the person only if `shouldTellStreak` says so. */
    private async checkFailed(serverUrl: string, failure: ICheckFailure, interval: number | null, retryAt: Date | null | undefined, asked: boolean | undefined): Promise<void> {
        const server = normalizeServer(serverUrl);
        const now = Date.now();
        const next = afterBackgroundFailure(this.watch.get(server) ?? FRESH_WATCH, now, interval ?? DEFAULT_CHECK_MINUTES * 60 * 1000, retryAt);
        const entry = checkLogEntry(serverHost(serverUrl), failure, new Date(now));

        console.warn(checkLogLine(entry));
        try {
            await this.store.writeCheckLog(serverUrl, serializeCheckLog(appendCheckLog(parseCheckLog(await this.store.readCheckLog(serverUrl)), entry)));
        }
        catch (error) {
            console.warn("Magnus: could not write the log of failed backup checks", error);
        }

        const tell = asked || shouldTellStreak(next, { now, focused: vscode.window.state.focused, lastActivityAt: this.lastActivityAt });

        this.watch.set(server, tell ? markStreakTold(next) : next);

        if (!tell || this.disposed) {
            return;
        }

        const message = backgroundFailingMessage(serverUrl, failure.reason, next.firstFailureAt !== null ? new Date(next.firstFailureAt) : null);

        void vscode.window.showWarningMessage(message, TRY_AGAIN).then(answer => {
            if (answer === TRY_AGAIN) {
                void this.backgroundCheck(serverUrl, "tick", { asked: true });
                this.noteUserActivity({ retry: false });
            }
        });
    }

    /** The roots whose stamp moved since their last completed backup, or could not be told. */
    private async rootsWithChanges(serverUrl: string, roots: readonly IBackupRoot[]): Promise<IBackupRoot[]> {
        const changed: IBackupRoot[] = [];

        for (const root of roots) {
            let answer: StampAnswer = { kind: "failed" };

            if (root.uri) {
                try {
                    const stamp = await this.api.getTreeStamp(serverUrl, root.uri);

                    answer = stamp ? { kind: "answered", stamp } : { kind: "unsupported" };
                }
                catch (error) {
                    console.warn("Magnus: could not read the server's stamp for a backed up item", error);
                }
            }
            if (itemNeedsRun(root.stamp, answer)) {
                changed.push(root);
            }
        }

        return changed;
    }

    /**
     * Whether this window does the background check for a server now, using
     * the lock under `~/.magnus`. With the periodic check off here, the lock
     * is only respected, never taken, so this window cannot keep another
     * window from checking. Any trouble with the lock file lets the check go
     * ahead: the lock saves duplicate work, and never blocks a backup.
     */
    private async mayCheck(serverUrl: string, intervalMs: number | null): Promise<boolean> {
        const server = normalizeServer(serverUrl);

        try {
            const now = Date.now();
            const raw = await this.store.readCheckLock(serverUrl);

            if (lockDecision(parseCheckLock(raw), this.windowId, now) === "held") {
                return false;
            }
            if (intervalMs === null) {
                return true;
            }

            const text = serializeCheckLock({ owner: this.windowId, heartbeatAt: now, ttlMs: lockTtlMs(intervalMs) });

            if (raw === null) {
                if (!await this.store.createCheckLock(serverUrl, text)) {
                    return false;
                }
            }
            else {
                await this.store.writeCheckLock(serverUrl, text);
            }

            // Two windows can both see a free lock; the last write wins, and
            // the other window sees it here and stands back.
            const mine = parseCheckLock(await this.store.readCheckLock(serverUrl))?.owner === this.windowId;

            if (mine) {
                this.heldLocks.add(server);
            }
            return mine;
        }
        catch (error) {
            console.warn("Magnus: could not use the background check lock, so this window checks anyway", error);
            return true;
        }
    }

    private async releaseCheckLock(server: string): Promise<void> {
        try {
            if (parseCheckLock(await this.store.readCheckLock(server))?.owner === this.windowId) {
                await this.store.removeCheckLock(server);
            }
        }
        catch {
            // It expires on its own.
        }
    }

    /** Tell the person once per situation; a background check finding the same thing again stays quiet. */
    private shouldReport(serverUrl: string, kind: ReportKind, situation: string | null): boolean {
        const server = normalizeServer(serverUrl);

        if (situation === null) {
            this.reported = clearReport(this.reported, server, kind);
            return false;
        }

        const noted = noteReport(this.reported, server, kind, situation);

        this.reported = noted.memory;
        return noted.report;
    }

    // #endregion

    // #region Running

    /** Queue a run behind any other run into the same repository and branch. */
    private async request(request: RunRequest): Promise<RunStatus> {
        const setup = findSetup(this.setups, request.serverUrl);

        if (!setup) {
            return { kind: "skipped" };
        }

        const key = queueKey(setup);
        const server = normalizeServer(request.serverUrl);

        if (request.mode === "background") {
            // Never wait behind another run: the next tick looks again.
            if (this.queue.isBusy(key) || this.waitingAutomatic.has(server)) {
                return { kind: "skipped" };
            }
        }
        else if (request.mode === "automatic") {
            if (this.waitingAutomatic.has(server)) {
                return { kind: "skipped" };
            }
            this.waitingAutomatic.add(server);
        }
        else if (this.queue.isBusy(key)) {
            flash(busyMessage(setup));
        }

        try {
            return await this.queue.run(key, async () => {
                if (request.mode === "automatic") {
                    this.waitingAutomatic.delete(server);
                }
                return await this.execute(request);
            });
        }
        catch (error) {
            console.error("Magnus: a backup failed unexpectedly", error);
            return { kind: "skipped" };
        }
    }

    private async execute(request: RunRequest): Promise<RunStatus> {
        if (this.disposed) {
            return { kind: "skipped" };
        }

        const setup = findSetup(await this.reloadSetups(), request.serverUrl);

        if (!setup) {
            return { kind: "skipped" };
        }

        const server = normalizeServer(setup.serverUrl);

        if (request.mode === "manual") {
            // The person is looking at it now: what was already said may be said again.
            this.reported = forgetReports(this.reported, server);
        }

        const session = await this.signIn(request.mode);

        if (!session) {
            if (request.mode === "automatic") {
                flash(NOT_SIGNED_IN_NOTE);
            }
            return { kind: "skipped" };
        }

        const token = session.accessToken;
        const target: IBackupTarget = { owner: setup.owner, repo: setup.repo, branch: setup.branch, baseFolder: setup.baseFolder };
        const work = async (report: (message: string) => void, isCancelled: () => boolean): Promise<RunStatus> => {
            try {
                return { kind: "finished", result: await this.backUp(request, setup, target, token, report, isCancelled) };
            }
            catch (error) {
                if (error instanceof BackupCancelled) {
                    if (request.mode !== "background") {
                        flash("Backup cancelled. Nothing was changed in the repository.");
                    }
                    return { kind: "skipped" };
                }
                if (request.mode === "manual") {
                    // A person asked: say so now, and offer to run it again. A run that
                    // started by itself after a push fails quietly, as a background check does.
                    void vscode.window.showErrorMessage(backupErrorMessage(error, target), TRY_AGAIN).then(answer => {
                        if (answer === TRY_AGAIN) {
                            void this.request(request);
                        }
                    });
                }
                return { kind: "failed", error, target };
            }
        };

        let status: RunStatus;

        if (request.mode === "manual") {
            status = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `Backing up to ${target.owner}/${target.repo}`, cancellable: true },
                (progress, token) => work(message => progress.report({ message }), () => token.isCancellationRequested)
            );

            if (status.kind === "finished") {
                // A manual backup that finished starts the background checks afresh.
                this.watch.set(server, afterBackgroundSuccess());
            }
        }
        else {
            // A run nobody asked for shows nothing while it works: the status
            // bar holds only the mode item.
            status = await work(() => undefined, () => this.disposed);
        }

        return status;
    }

    /** Find the roots on the server again. Missing ones are reported and left out. */
    private async locate(request: RunRequest, fetch: FetchChildren): Promise<LocatedRoot[]> {
        const located: LocatedRoot[] = [];
        const missing: IBackupRoot[] = [];

        for (const root of request.roots) {
            const found = await locateRoot(fetch, root);

            if (found && found.descriptor.uri) {
                located.push({ root, displaySegments: found.displaySegments, uri: found.descriptor.uri });
            }
            else {
                missing.push(root);
            }
        }

        const tell = request.mode !== "background"
            || this.shouldReport(request.serverUrl, "missing", missing.length > 0 ? missingSituation(missing.map(m => m.displaySegments)) : null);

        if (tell) {
            for (const root of missing) {
                vscode.window.showWarningMessage(rootMissingMessage(request.serverUrl, root.displaySegments));
            }
        }

        return located;
    }

    /** The server's stamp for an item, or null when it cannot say. Never fails the run. */
    private async stampOf(serverUrl: string, uri: string): Promise<IStampObservation | null> {
        try {
            return await this.api.getTreeStamp(serverUrl, uri);
        }
        catch (error) {
            console.warn("Magnus: could not read the server's stamp for a backed up item", error);
            return null;
        }
    }

    /** The files under one root: the bulk listing with hashes when complete, else the walk. See `listRootFiles`. */
    private async listRoot(serverUrl: string, root: LocatedRoot, fetch: FetchChildren, report: (message: string) => void, isCancelled: () => boolean): Promise<IBackupSourceEntry[]> {
        const name = root.displaySegments[root.displaySegments.length - 1];

        report(`Listing the files in ${name} on the server.`);

        const listed = await listRootFiles(() => this.api.getFlatTree(serverUrl, root.uri, "hash"), fetch, serverUrl, root.displaySegments, root.uri, {
            isCancelled,
            onFolder: count => report(`Listing the files in ${name} on the server (${count} folders so far).`),
            onBulkFailed: error => console.warn("Magnus: the bulk listing failed, so the backup walks the tree instead", error)
        });

        return listed.entries;
    }

    private async backUp(
        request: RunRequest,
        setup: IBackupServerSetup,
        target: IBackupTarget,
        token: string,
        report: (message: string) => void,
        isCancelled: () => boolean
    ): Promise<BackupResult | null> {
        const { serverUrl } = setup;
        const github = new GitHubClient(token);
        const fetch: FetchChildren = uri => this.api.getChildItems(serverUrl, uri);
        const stopIfCancelled = (): void => {
            if (isCancelled()) {
                throw new BackupCancelled();
            }
        };

        report(`Finding the items on ${serverHost(serverUrl)}.`);

        const located = await this.locate(request, memoize(fetch));

        if (located.length === 0) {
            return null;
        }

        const entries: IBackupSourceEntry[] = [];

        for (const root of located) {
            stopIfCancelled();
            // Taken before the listing, so a change made during the run
            // moves the stamp again and the next check looks.
            root.stamp = await this.stampOf(serverUrl, root.uri);
            entries.push(...await this.listRoot(serverUrl, root, fetch, report, isCancelled));
        }

        stopIfCancelled();

        const developer = await github.getCommitIdentity();
        const journal = await this.store.readJournal(serverUrl);
        const firstTime = located.some(r => r.root.backedUpAt === null);
        // A root found under a new name keeps its old folder in scope for
        // this run, so the copies under the old name are removed (after
        // confirmation, as every removal is).
        const scopeRoots = located.flatMap(r => (r.displaySegments.join("\n") === r.root.displaySegments.join("\n") ? [r.displaySegments] : [r.displaySegments, r.root.displaySegments]));
        let review: IBackupPlan | null = null;

        const result: BackupResult = await runBackup({
            github,
            target,
            serverUrl,
            scopeRoots,
            files: queuedReads(entries, url => this.api.getFileContent(url), { isCancelled }),
            journal,
            developer,
            requireConfirmation: firstTime,
            units: pageUnits(entries),
            confirm: async (summary, plan) => {
                stopIfCancelled();

                if (request.mode !== "manual") {
                    review = plan;
                    return false;
                }
                return await this.confirm(target, scopeLabel(located.map(r => r.displaySegments)), summary, plan);
            },
            progress: event => {
                if (CANCELLABLE_STEPS.has(event.step)) {
                    stopIfCancelled();
                }
                report(event.step === "reading-server" && event.done !== undefined && event.total !== undefined
                    ? `Reading files from the server: ${event.done} of ${event.total}.`
                    : event.message);
            }
        });

        if (result.outcome !== "other-server") {
            console.info(`Magnus: backup of ${serverHost(serverUrl)} read ${result.filesRead} files and skipped ${result.filesSkipped} unchanged files${result.hashMismatches > 0 ? `; ${result.hashMismatches} changed while being read` : ""}.`);
        }

        await this.finish(request, setup, target, located, result, review, firstTime);
        return result;
    }

    /** The modal before committing. The safe choice comes first when files would be removed. */
    private async confirm(target: IBackupTarget, scope: string, summary: string, plan: IBackupPlan): Promise<boolean> {
        const backUp: vscode.MessageItem = { title: "Back Up" };
        const goBack: vscode.MessageItem = { title: "Go Back" };
        const options: vscode.MessageOptions = { modal: true, detail: confirmationDetail(summary, plan) };
        const question = confirmationQuestion(target, scope);
        const answer = plan.remove.length > 0
            ? await vscode.window.showWarningMessage(question, options, goBack, backUp)
            : await vscode.window.showInformationMessage(question, options, backUp);

        return answer === backUp;
    }

    /** Files left alone: always said after a run a person asked for, once per situation otherwise. */
    private reportConflicts(request: RunRequest, target: IBackupTarget, conflicts: readonly IBackupConflict[]): void {
        const tell = request.mode === "manual"
            || this.shouldReport(request.serverUrl, "conflicts", conflicts.length > 0 ? conflictSituation(conflicts) : null);

        if (tell && conflicts.length > 0) {
            vscode.window.showWarningMessage(conflictsMessage(target, conflicts));
        }
    }

    private async finish(request: RunRequest, setup: IBackupServerSetup, target: IBackupTarget, located: LocatedRoot[], result: BackupResult, review: IBackupPlan | null, firstTime: boolean): Promise<void> {
        const { serverUrl } = setup;
        const recordRun = async (): Promise<void> => {
            await this.updateSetup(serverUrl, s => {
                let next = s;

                if (request.addRoots) {
                    for (const r of located) {
                        next = withRoot(next, r.root.displaySegments, r.uri);
                    }
                }
                return withBackedUp(next, located.map(r => ({ previous: r.root.displaySegments, current: r.displaySegments, uri: r.uri, stamp: r.stamp ?? null })), new Date().toISOString());
            });
            if (request.node) {
                this.tree.repaint(request.node);
            }
            this.repaintRows(serverUrl, located.flatMap(r => [r.displaySegments, r.root.displaySegments]));
        };

        if (result.outcome === "committed" || result.outcome === "up-to-date") {
            // Nothing is waiting for review any more.
            this.shouldReport(serverUrl, "review", null);
        }

        switch (result.outcome) {
            case "committed": {
                try {
                    await this.store.removeJournalEntries(serverUrl, result.consumed);
                }
                catch (error) {
                    console.error("Magnus: could not tidy the push journal after a backup", error);
                }
                await recordRun();

                // A backup nobody asked for says nothing when it works.
                if (request.mode === "manual") {
                    const open = "Open on GitHub";
                    const last = result.commits[result.commits.length - 1];

                    void vscode.window.showInformationMessage(committedMessage(target, result), open).then(answer => {
                        if (answer === open && last) {
                            void vscode.env.openExternal(vscode.Uri.parse(commitWebUrl(target, last.sha), true));
                        }
                    });
                }
                this.reportConflicts(request, target, result.conflicts);
                return;
            }
            case "up-to-date":
                await recordRun();
                if (request.mode === "manual") {
                    flash(UP_TO_DATE_MESSAGE);
                }
                this.reportConflicts(request, target, result.conflicts);
                return;
            case "declined": {
                if (request.mode === "manual") {
                    return;
                }

                const plan: IBackupPlan = review ?? result.plan;

                if (!this.shouldReport(serverUrl, "review", reviewSituation(plan, firstTime))) {
                    return;
                }

                const message = plan.remove.length > 0 || plan.conflicts.length > 0
                    ? needsReviewMessage(serverUrl, plan)
                    : firstBackupNeedsReviewMessage(serverUrl);
                const reviewIt = "Review Backup";

                // Not awaited: a notification can wait in the notification
                // center for a long time, and the queue must not wait with it.
                void vscode.window.showWarningMessage(message, reviewIt).then(async answer => {
                    if (answer !== reviewIt || this.disposed) {
                        return;
                    }

                    const current = findSetup(await this.reloadSetups(), serverUrl);

                    if (current && current.roots.length > 0) {
                        await this.request({ serverUrl: current.serverUrl, roots: current.roots, mode: "manual" });
                    }
                });
                return;
            }
            case "other-server":
                if (request.mode !== "background" || this.shouldReport(serverUrl, "review", `other-server:${result.server}`)) {
                    vscode.window.showErrorMessage(otherServerMessage(target, result.server));
                }
                return;
        }
    }

    // #endregion
}

/** Wire Backup to GitHub into the extension. */
export function registerBackup(context: vscode.ExtensionContext, api: Api, tree: MagnusTreeDataProvider, pending: IPendingChanges): void {
    new BackupFeature(api, tree, new PendingStore()).register(context, pending);
}
