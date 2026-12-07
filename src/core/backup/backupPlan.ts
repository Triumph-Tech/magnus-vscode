/**
 * Deciding what one backup run changes in the repository.
 *
 * Pure: it compares content ids only. The server is the source of truth for
 * every file the manifest lists, and a person owns every file it does not.
 *
 * - A server file whose path the manifest lists is added if the repository
 *   lacks it, updated if the content differs, otherwise unchanged.
 * - A server file at a path the repository holds but the manifest does not
 *   list is never overwritten. Identical content is adopted into the manifest;
 *   different content is reported as a conflict and left alone.
 * - A file is removed only when the manifest lists it, it lies inside this
 *   run's scope, the server no longer has it, and the repository still holds
 *   it. A listed file already gone from the repository is just dropped from
 *   the manifest.
 * - Manifest entries outside the scope are carried over untouched.
 * - Every file the manifest lists afterwards carries the fingerprints of its
 *   content (sha256 and Git blob sha) when the caller knows its sha256, so the
 *   next run can skip reading it if nothing moved.
 */

import { BACKUP_MANIFEST_NAME, compareText } from "./backupPaths";
import { IBackupManifest, IBackupManifestEntry, manifestEntry } from "./backupManifest";

/** One file the server has, already placed. */
export interface IServerFileState {
    /** Path relative to the backup folder. */
    path: string;
    contentUrl: string;
    /** Git blob sha of the server content. */
    sha: string;
    /** sha256 hex of the server content, when known. Recorded in the manifest. */
    sha256?: string;
}

export interface IPlannedWrite {
    path: string;
    contentUrl: string;
    sha: string;
    sha256?: string;
}

export interface IPlannedRemoval {
    path: string;
    contentUrl: string;
}

export interface IBackupConflict {
    path: string;
    contentUrl: string;
    serverSha: string;
    repoSha: string;
}

export interface IBackupPlanInput {
    serverFiles: readonly IServerFileState[];
    /** Every file under the backup folder: path relative to it, to blob sha. */
    repoFiles: ReadonlyMap<string, string>;
    previous: IBackupManifest;
    /**
     * The folders backed up this run, relative to the backup folder, as
     * `scopePrefix` gives them. "" means the whole backup folder. Removals
     * only happen inside these.
     */
    scope: readonly string[];
}

export interface IBackupPlan {
    add: IPlannedWrite[];
    update: IPlannedWrite[];
    remove: IPlannedRemoval[];
    /** Server files the repository already holds byte for byte. */
    unchanged: number;
    /** Paths a person wrote that matched the server and are now listed. */
    adopted: string[];
    /** Paths a person wrote that differ from the server; left alone. */
    conflicts: IBackupConflict[];
    /** Listed paths gone from both server and repository; no longer listed. */
    dropped: string[];
    /** The manifest once this plan is applied. */
    manifest: IBackupManifest;
}

/** Whether `path` lies inside one of the scope folders. */
export function inScope(path: string, scope: readonly string[]): boolean {
    const lower = path.toLowerCase();

    return scope.some(prefix => prefix === "" || lower.startsWith(`${prefix.toLowerCase()}/`));
}

/** Whether a plan changes any file in the repository. */
export function planHasFileChanges(plan: IBackupPlan): boolean {
    return plan.add.length + plan.update.length + plan.remove.length > 0;
}

export function planBackup(input: IBackupPlanInput): IBackupPlan {
    const { repoFiles, previous, scope } = input;
    const listed = previous.files;
    const files: Record<string, IBackupManifestEntry> = {};
    const plan: IBackupPlan = {
        add: [],
        update: [],
        remove: [],
        unchanged: 0,
        adopted: [],
        conflicts: [],
        dropped: [],
        manifest: { version: 1, server: previous.server, files }
    };
    const serverPaths = new Set<string>();

    for (const file of input.serverFiles) {
        if (file.path === BACKUP_MANIFEST_NAME || serverPaths.has(file.path)) {
            continue;
        }

        serverPaths.add(file.path);

        const repoSha = repoFiles.get(file.path);
        const isListed = Object.prototype.hasOwnProperty.call(listed, file.path);
        const write: IPlannedWrite = { path: file.path, contentUrl: file.contentUrl, sha: file.sha, sha256: file.sha256 };

        if (repoSha === undefined) {
            plan.add.push(write);
        }
        else if (repoSha === file.sha) {
            plan.unchanged++;

            if (!isListed) {
                plan.adopted.push(file.path);
            }
        }
        else if (isListed) {
            plan.update.push(write);
        }
        else {
            plan.conflicts.push({ path: file.path, contentUrl: file.contentUrl, serverSha: file.sha, repoSha });
            continue;
        }

        files[file.path] = manifestEntry(file.contentUrl, file.sha256, file.sha256 === undefined ? undefined : file.sha);
    }

    for (const path of Object.keys(listed)) {
        if (serverPaths.has(path)) {
            continue;
        }

        if (!inScope(path, scope)) {
            files[path] = { ...listed[path] };
        }
        else if (repoFiles.has(path)) {
            plan.remove.push({ path, contentUrl: listed[path].contentUrl });
        }
        else {
            plan.dropped.push(path);
        }
    }

    const byPath = (a: { path: string }, b: { path: string }): number => compareText(a.path, b.path);

    plan.add.sort(byPath);
    plan.update.sort(byPath);
    plan.remove.sort(byPath);
    plan.conflicts.sort(byPath);
    plan.adopted.sort(compareText);
    plan.dropped.sort(compareText);

    return plan;
}
