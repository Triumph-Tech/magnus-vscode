/**
 * One Backup to GitHub run, start to finish.
 *
 * The server is the source of truth. The run reads the branch and the backup
 * folder from GitHub, places every server file in scope, and reads from the
 * server only the files it cannot prove unchanged by fingerprint (see
 * `backupFingerprints.ts`): a file whose server hash, manifest entry and
 * repository blob all agree is planned as unchanged without being read. It
 * then plans, asks for confirmation when needed, then writes up to two commits on top of the
 * branch: the developer's own pushes first, then Magnus's catch-up with
 * everything else. Each commit carries the manifest as it stands after that
 * commit. The branch is moved once, at the end, by a fast-forward update; if
 * the branch moved meanwhile, the run reads it again and plans again, at most
 * `MAX_BRANCH_RETRIES` times. Nothing is ever forced, and nothing outside the
 * backup folder is touched.
 *
 * All outside calls are passed in, so the whole run is testable without VS
 * Code or a real GitHub.
 */

import { mainDomain } from "../batchPending";
import type { JournalEntry } from "../pendingStore";
import { splitAttribution } from "./attribution";
import { hashAgrees, unchangedBlobSha } from "./backupFingerprints";
import {
    BackupManifestParse,
    IBackupManifest,
    manifestEntry,
    manifestOwners,
    normalizeSha256,
    parseBackupManifest,
    serializeBackupManifest
} from "./backupManifest";
import {
    BACKUP_MANIFEST_NAME,
    IDisambiguation,
    mapBackupPaths,
    normalizeBaseFolder,
    repoPath,
    scopePrefix
} from "./backupPaths";
import { IBackupConflict, IBackupPlan, IPlannedWrite, IServerFileState, planBackup, planHasFileChanges } from "./backupPlan";
import {
    catchUpCommitMessage,
    developerCommitMessage,
    FileChangeKind,
    IBackupTarget,
    ICommitFileLine,
    ICommitScope,
    ICommitUnits,
    scopeLabel,
    summarizeBackup
} from "./commitMessages";
import { gitBlobSha, sha256Hex } from "./gitSha";
import { GitHubError, IBackupGitHub, ICommitIdentity, TreeChange } from "./gitHubClient";

export const MAX_BRANCH_RETRIES = 3;
/**
 * Author of catch-up commits: the bot user of the `magnus-rock` GitHub App.
 * GitHub matches a commit's author to an account by email alone, so this
 * address is what makes the commit show the Magnus logo. The app is a name
 * tag only: it has no permissions and Magnus never signs in as it.
 */
export const MAGNUS_IDENTITY: ICommitIdentity = {
    name: "magnus-rock[bot]",
    email: "366243052+magnus-rock[bot]@users.noreply.github.com"
};

/**
 * One server file in scope. `read` is called at most once per run, and only
 * when the file cannot be proved unchanged from `sha256`. The run may ask for
 * many files before awaiting any, so the source limits how many reads run at
 * once (`queuedReads` does).
 */
export interface IBackupSourceFile {
    /** Display names from the top of the Magnus tree down to this item. */
    displaySegments: readonly string[];
    /** The content's real file name, for its extension. */
    fileName: string;
    contentUrl: string;
    /** sha256 of the content as the server's listing reported it. Absent means not known. */
    sha256?: string;
    read(): Promise<Uint8Array>;
}

export type BackupProgressStep =
    | "reading-github"
    | "reading-server"
    | "planning"
    | "writing"
    | "committing"
    | "moving-branch"
    | "retrying";

export interface IBackupProgress {
    step: BackupProgressStep;
    /** A plain sentence to show. */
    message: string;
    done?: number;
    /** Unknown while server files are still arriving. */
    total?: number;
}

export interface IRunBackupInput {
    github: IBackupGitHub;
    target: IBackupTarget;
    serverUrl: string;
    /** Display paths of the roots backed up this run, such as one mobile app. */
    scopeRoots: readonly (readonly string[])[];
    files: Iterable<IBackupSourceFile> | AsyncIterable<IBackupSourceFile>;
    /** This computer's journal for the server, from `PendingStore.readJournal`. */
    journal: readonly JournalEntry[];
    /** The developer who pushed, named as co-author of the developer commit. Magnus authors and commits every commit. */
    developer: ICommitIdentity;
    /** Author of the catch-up commit. Defaults to `MAGNUS_IDENTITY`. */
    magnus?: ICommitIdentity;
    /** Always ask before committing. Removals and conflicts ask regardless. */
    requireConfirmation?: boolean;
    /** Return true to go ahead. Not called when there is nothing to commit. */
    confirm(summary: string, plan: IBackupPlan): Promise<boolean>;
    progress?(event: IBackupProgress): void;
    /** Notes by content URL, used when the journal entry has none. */
    notes?: ReadonlyMap<string, string>;
    /** How to count pages (or similar) in the developer commit subject. */
    units?: ICommitUnits;
}

export interface IBackupCommit {
    sha: string;
    kind: "developer" | "catch-up";
    message: string;
    added: number;
    changed: number;
    removed: number;
}

/** How much of the server a run had to read. */
export interface IBackupReading {
    /** Files whose content was read from the server. */
    filesRead: number;
    /** Files proved unchanged by fingerprint, so their content was not read. */
    filesSkipped: number;
    /** Files whose bytes did not match the hash the listing reported; the bytes read were used. */
    hashMismatches: number;
}

type PlannedOutcome = IBackupReading & {
    conflicts: IBackupConflict[];
    disambiguated: IDisambiguation[];
    plan: IBackupPlan;
    summary: string;
};

export type BackupResult =
    | (PlannedOutcome & {
        /** Commits were made and the branch now points at the last one. */
        outcome: "committed";
        commits: IBackupCommit[];
        consumed: JournalEntry[];
    })
    | (PlannedOutcome & {
        /** The repository already matched the server. No commit was made. */
        outcome: "up-to-date";
    })
    | (PlannedOutcome & {
        /** The person said no. Nothing was written to the branch. */
        outcome: "declined";
    })
    | {
        /** The folder's manifest names another server. Nothing was written. */
        outcome: "other-server";
        server: string;
    };

type LoadedFile = { source: IBackupSourceFile; bytes: Uint8Array; sha: string; sha256: string };

type Snapshot = {
    head: { commitSha: string; treeSha: string };
    repoFiles: Map<string, string>;
    parse: BackupManifestParse;
    manifestText: string | null;
};

async function readSnapshot(input: IRunBackupInput, baseFolder: string): Promise<Snapshot> {
    const { owner, repo, branch } = input.target;
    const head = await input.github.getBranchHead(owner, repo, branch);
    const folder = await input.github.getFolderTree(owner, repo, head.treeSha, baseFolder);
    const manifestSha = folder.files.get(BACKUP_MANIFEST_NAME);
    const manifestText = manifestSha === undefined
        ? null
        : Buffer.from(await input.github.getBlob(owner, repo, manifestSha)).toString("utf8");
    const repoFiles = new Map(folder.files);

    repoFiles.delete(BACKUP_MANIFEST_NAME);

    return { head, repoFiles, parse: parseBackupManifest(manifestText, input.serverUrl), manifestText };
}

/** Every server file in scope, once each, without reading any content. */
async function listSources(input: IRunBackupInput): Promise<IBackupSourceFile[]> {
    const sources: IBackupSourceFile[] = [];
    const seen = new Set<string>();

    for await (const source of input.files as AsyncIterable<IBackupSourceFile>) {
        if (!seen.has(source.contentUrl)) {
            seen.add(source.contentUrl);
            sources.push(source);
        }
    }

    return sources;
}

/**
 * Read the given files into the cache. All reads are asked for first, so the
 * source can keep several in flight, then awaited in order.
 */
async function readInto(
    files: readonly IBackupSourceFile[],
    cache: Map<string, LoadedFile>,
    reading: IBackupReading,
    progress: IRunBackupInput["progress"]
): Promise<void> {
    const started = files.map(source => {
        const bytes = source.read();

        bytes.catch(() => undefined);
        return { source, bytes };
    });
    let done = 0;

    for (const { source, bytes } of started) {
        const content = await bytes;
        const sha256 = sha256Hex(content);

        if (!hashAgrees(source.sha256, sha256)) {
            // Changed between the listing and the read. The bytes are newer.
            reading.hashMismatches++;
        }

        cache.set(source.contentUrl, { source, bytes: content, sha: gitBlobSha(content), sha256 });
        done++;
        progress?.({ step: "reading-server", message: `Read ${done} of ${files.length} files from the server.`, done, total: files.length });
    }
}

/** The manifest with some writes applied, for the developer commit. */
function withWrites(manifest: IBackupManifest, writes: readonly IPlannedWrite[]): IBackupManifest {
    const files = { ...manifest.files };

    for (const write of writes) {
        files[write.path] = manifestEntry(write.contentUrl, write.sha256, write.sha256 === undefined ? undefined : write.sha);
    }

    return { version: 1, server: manifest.server, files };
}

function count(lines: readonly ICommitFileLine[], kind: FileChangeKind): number {
    return lines.filter(l => l.kind === kind).length;
}

export async function runBackup(input: IRunBackupInput): Promise<BackupResult> {
    const { owner, repo } = input.target;
    const baseFolder = normalizeBaseFolder(input.target.baseFolder);
    const target: IBackupTarget = { ...input.target, baseFolder };
    const magnus = input.magnus ?? MAGNUS_IDENTITY;
    const scope = input.scopeRoots.map(root => scopePrefix(root));
    // Commit subjects name the main domain, as the suggested backup folder does.
    const host = mainDomain(input.serverUrl);
    const say = (step: BackupProgressStep, message: string, done?: number, total?: number): void => input.progress?.({ step, message, done, total });
    const toRepo = (relative: string): string => {
        const path = repoPath(baseFolder, relative);

        // A last guard: every write stays inside the backup folder.
        if (baseFolder !== "" && !path.startsWith(`${baseFolder}/`)) {
            throw new Error(`Refusing to write ${path}: it is outside the backup folder ${baseFolder}.`);
        }
        return path;
    };

    say("reading-github", `Reading ${owner}/${input.target.repo} on GitHub.`);

    let snapshot = await readSnapshot(input, baseFolder);

    if (snapshot.parse.kind === "other-server") {
        return { outcome: "other-server", server: snapshot.parse.server };
    }

    const sources = await listSources(input);
    const byUrl = new Map<string, LoadedFile>();
    const reading: IBackupReading = { filesRead: 0, filesSkipped: 0, hashMismatches: 0 };
    let confirmedSummary: string | null = null;

    for (let attempt = 0; ; attempt++) {
        if (snapshot.parse.kind === "other-server") {
            return { outcome: "other-server", server: snapshot.parse.server };
        }

        const previous = snapshot.parse.manifest;
        const repoFiles = snapshot.repoFiles;
        const mapping = mapBackupPaths(sources.map(f => ({
            displaySegments: f.displaySegments,
            fileName: f.fileName,
            contentUrl: f.contentUrl
        })), manifestOwners(previous));
        // Fingerprints first: only what cannot be proved unchanged is read.
        // A file read on an earlier attempt keeps what was read.
        const placed = sources.map(source => {
            const path = mapping.paths.get(source.contentUrl)!;
            const blob = byUrl.has(source.contentUrl)
                ? null
                : unchangedBlobSha({ path, contentUrl: source.contentUrl, serverSha256: source.sha256 }, previous, repoFiles);

            return { source, path, blob };
        });
        const toRead = placed.filter(p => p.blob === null && !byUrl.has(p.source.contentUrl)).map(p => p.source);

        if (toRead.length > 0) {
            say("reading-server", `Reading ${toRead.length} files from the server.`, 0, toRead.length);
            await readInto(toRead, byUrl, reading, input.progress);
        }

        reading.filesRead = byUrl.size;
        reading.filesSkipped = sources.length - byUrl.size;

        const serverFiles: IServerFileState[] = placed.map(({ source, path, blob }) => {
            const loaded = byUrl.get(source.contentUrl);

            return loaded
                ? { path, contentUrl: source.contentUrl, sha: loaded.sha, sha256: loaded.sha256 }
                : { path, contentUrl: source.contentUrl, sha: blob!, sha256: normalizeSha256(source.sha256) };
        });

        say("planning", "Comparing the server with the repository.");

        const plan = planBackup({ serverFiles, repoFiles, previous, scope });
        const summary = summarizeBackup(target, plan);
        const finalText = serializeBackupManifest(plan.manifest);
        const manifestNeedsWrite = snapshot.manifestText === null
            ? Object.keys(plan.manifest.files).length > 0
            : snapshot.manifestText !== finalText;
        const common = { conflicts: plan.conflicts, disambiguated: mapping.disambiguated, plan, summary, ...reading };

        if (!planHasFileChanges(plan) && !manifestNeedsWrite) {
            return { outcome: "up-to-date", ...common };
        }

        const mustAsk = input.requireConfirmation === true || plan.remove.length > 0 || plan.conflicts.length > 0;

        if (mustAsk && summary !== confirmedSummary) {
            if (!await input.confirm(summary, plan)) {
                return { outcome: "declined", ...common };
            }
            confirmedSummary = summary;
        }

        // Split adds and updates between the developer and Magnus.
        const writes = [
            ...plan.add.map(w => ({ ...w, kind: "added" as const, sha256: byUrl.get(w.contentUrl)!.sha256 })),
            ...plan.update.map(w => ({ ...w, kind: "changed" as const, sha256: byUrl.get(w.contentUrl)!.sha256 }))
        ];
        const split = splitAttribution(writes, input.journal);
        const noteFor = (contentUrl: string, journalNote?: string): string | undefined =>
            journalNote && journalNote.trim() !== "" ? journalNote : input.notes?.get(contentUrl);
        const developerLines: ICommitFileLine[] = split.developer.map(({ change, entry }) => ({ path: change.path, kind: change.kind, note: noteFor(change.contentUrl, entry.note) }));
        const magnusLines: ICommitFileLine[] = [
            ...split.magnus.map(change => ({ path: change.path, kind: change.kind as FileChangeKind, note: noteFor(change.contentUrl) })),
            ...plan.remove.map(r => ({ path: r.path, kind: "removed" as const }))
        ];
        const contentOf = (path: string, contentUrl: string): TreeChange => ({ path: toRepo(path), content: byUrl.get(contentUrl)!.bytes });
        const manifestChange = (manifest: IBackupManifest): TreeChange => ({
            path: toRepo(BACKUP_MANIFEST_NAME),
            content: new Uint8Array(Buffer.from(serializeBackupManifest(manifest), "utf8"))
        });
        const scopes: ICommitScope[] = input.scopeRoots.filter(root => root.length > 0).map(root => {
            const prefix = scopePrefix(root);

            return {
                name: root[root.length - 1],
                prefix,
                first: !Object.keys(previous.files).some(path => prefix === "" || path === prefix || path.startsWith(`${prefix}/`))
            };
        });
        const commits: IBackupCommit[] = [];
        let parent = snapshot.head.commitSha;
        let tree = snapshot.head.treeSha;
        const writeProgress = (done: number, total: number): void => say("writing", `Prepared ${done} of ${total} files.`, done, total);

        if (developerLines.length > 0) {
            // With no catch-up to follow, this commit carries the final manifest.
            const manifest = magnusLines.length > 0 ? withWrites(previous, split.developer.map(d => d.change)) : plan.manifest;
            const changes = [...split.developer.map(d => contentOf(d.change.path, d.change.contentUrl)), manifestChange(manifest)];
            const message = developerCommitMessage({ host, scope: scopeLabel(input.scopeRoots), files: developerLines, units: input.units, scopes, pushedBy: input.developer });

            say("writing", `Writing ${developerLines.length} files you pushed.`);
            tree = await input.github.createTree(owner, repo, tree, changes, writeProgress);
            say("committing", "Committing your pushes.");
            parent = await input.github.createCommit(owner, repo, { message, tree, parents: [parent], author: magnus, committer: magnus });
            commits.push({ sha: parent, kind: "developer", message, added: count(developerLines, "added"), changed: count(developerLines, "changed"), removed: 0 });
        }

        if (magnusLines.length > 0 || developerLines.length === 0) {
            const changes: TreeChange[] = [
                ...split.magnus.map(change => contentOf(change.path, change.contentUrl)),
                ...plan.remove.map(r => ({ path: toRepo(r.path), remove: true as const })),
                manifestChange(plan.manifest)
            ];
            const message = catchUpCommitMessage({ host, files: magnusLines, scopes });

            say("writing", `Writing ${magnusLines.length} other changes from the server.`);
            tree = await input.github.createTree(owner, repo, tree, changes, writeProgress);
            say("committing", "Committing the catch-up.");
            parent = await input.github.createCommit(owner, repo, { message, tree, parents: [parent], author: magnus, committer: magnus });
            commits.push({ sha: parent, kind: "catch-up", message, added: count(magnusLines, "added"), changed: count(magnusLines, "changed"), removed: count(magnusLines, "removed") });
        }

        say("moving-branch", `Moving ${input.target.branch} to the new commit.`);

        try {
            await input.github.updateBranch(owner, repo, input.target.branch, parent);
        }
        catch (error) {
            if (error instanceof GitHubError && error.kind === "not-fast-forward" && attempt < MAX_BRANCH_RETRIES) {
                say("retrying", `${input.target.branch} changed on GitHub meanwhile. Reading it again.`);
                snapshot = await readSnapshot(input, baseFolder);
                continue;
            }
            throw error;
        }

        return { outcome: "committed", commits, consumed: split.consumed, ...common };
    }
}
