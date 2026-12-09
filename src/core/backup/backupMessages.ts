/**
 * What Backup to GitHub says to people, in plain sentences.
 *
 * Pure, so every message is covered by tests. The VS Code side only decides
 * where a message appears.
 */

import type { IBackupConflict, IBackupPlan } from "./backupPlan";
import { serverHost, type IBackupTarget } from "./commitMessages";
import { GitHubError } from "./gitHubClient";
import type { BackupResult } from "./runBackup";
import { BackupCancelled, BackupReadError } from "./backupSource";

/** How many paths a confirmation or warning lists before "and N more". */
export const LISTED_PATHS = 5;

export const UP_TO_DATE_MESSAGE = "Backup is up to date.";
export const NOT_SIGNED_IN_NOTE = "Backup skipped: you are not signed in to GitHub in VS Code.";
export const NOTHING_SET_UP_MESSAGE = "Nothing is being backed up yet. In the Servers list, right-click a mobile app, theme or similar item and choose Back Up to GitHub.";

function repoName(target: IBackupTarget): string {
    return `${target.owner}/${target.repo}`;
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
}

/** Up to `LISTED_PATHS` paths, one per line, then a count of the rest. */
export function listPaths(paths: readonly string[], max: number = LISTED_PATHS): string {
    const shown = paths.slice(0, max).map(p => `  ${p}`);

    if (paths.length > max) {
        shown.push(`  and ${plural(paths.length - max, "more file", "more files")}`);
    }

    return shown.join("\n");
}

/** The detail of the confirmation: the summary, then the files to remove and the files left alone. */
export function confirmationDetail(summary: string, plan: Pick<IBackupPlan, "remove" | "conflicts">): string {
    const parts = [summary];

    if (plan.remove.length > 0) {
        parts.push(`Files to remove from the repository:\n${listPaths(plan.remove.map(r => r.path))}`);
    }
    if (plan.conflicts.length > 0) {
        parts.push(`Files left alone:\n${listPaths(plan.conflicts.map(c => c.path))}`);
    }

    return parts.join("\n\n");
}

/** The confirmation's question. */
export function confirmationQuestion(target: IBackupTarget, scope: string): string {
    return scope === ""
        ? `Back up to ${repoName(target)}?`
        : `Back up ${scope} to ${repoName(target)}?`;
}

/** After a run that committed: counts across both commits. */
export function committedMessage(target: IBackupTarget, result: Extract<BackupResult, { outcome: "committed" }>): string {
    const added = result.commits.reduce((n, c) => n + c.added, 0);
    const changed = result.commits.reduce((n, c) => n + c.changed, 0);
    const removed = result.commits.reduce((n, c) => n + c.removed, 0);
    const parts = [
        added > 0 ? `${added} added` : "",
        changed > 0 ? `${changed} changed` : "",
        removed > 0 ? `${removed} removed` : ""
    ].filter(p => p !== "");

    return parts.length === 0
        ? `Backed up to ${repoName(target)} on branch ${target.branch}. The backup's list of files was updated.`
        : `Backed up to ${repoName(target)} on branch ${target.branch}: ${parts.join(", ")}.`;
}

/** The commit's page on github.com. */
export function commitWebUrl(target: Pick<IBackupTarget, "owner" | "repo">, sha: string): string {
    return `https://github.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/commit/${encodeURIComponent(sha)}`;
}

/** A short status bar line after an automatic run that committed. */
export function committedStatus(target: IBackupTarget): string {
    return `Backed up to ${repoName(target)}.`;
}

/**
 * A short status bar line after a background check committed changes from
 * the server. Undefined when nothing but the backup's own list changed, so
 * the person hears nothing when the backup was already up to date.
 */
export function backgroundCommittedStatus(serverUrl: string, result: Extract<BackupResult, { outcome: "committed" }>): string | undefined {
    const changes = result.commits.reduce((n, c) => n + c.added + c.changed + c.removed, 0);

    return changes === 0 ? undefined : `Backed up ${plural(changes, "change", "changes")} from ${serverHost(serverUrl)}.`;
}

/** The button on a failure message that runs the backup or the check again. */
export const TRY_AGAIN = "Try Again";

/** A time of day for messages, such as "9:05 AM", in the person's own format. */
export function timeOfDay(when: Date): string {
    return when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/**
 * The one message for a streak of failed background checks, shown only while
 * the person is using Magnus. `reason` is the short sentence from
 * `describeCheckFailure`; `firstFailedAt` is when the streak began.
 */
export function backgroundFailingMessage(serverUrl: string, reason: string, firstFailedAt: Date | null, formatTime: (when: Date) => string = timeOfDay): string {
    const why = reason.trim() === "" ? "" : ` ${reason.trim().replace(/\.?$/, ".")}`;
    const since = firstFailedAt ? ` The first failed check was at ${formatTime(firstFailedAt)}.` : "";

    return `Magnus could not check ${serverHost(serverUrl)} for backup changes.${why} Backups will keep retrying.${since}`;
}

/** A status bar line once a server that failed its checks answers again. */
export function backgroundRecoveredStatus(serverUrl: string): string {
    return `Magnus reached ${serverHost(serverUrl)} again. Backup checks are back to normal.`;
}

/** A status bar line when Try Again finds a backup of the server already running. */
export function checkBusyStatus(serverUrl: string): string {
    return `A backup of ${serverHost(serverUrl)} is already running. Try again when it finishes.`;
}

/** Files the backup left alone because a person put them there. */
export function conflictsMessage(target: IBackupTarget, conflicts: readonly Pick<IBackupConflict, "path">[]): string {
    const paths = conflicts.map(c => c.path);
    const shown = paths.slice(0, 3).join(", ");
    const list = paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
    const lead = conflicts.length === 1
        ? `Magnus left 1 file in ${repoName(target)} alone because Magnus did not write it and it differs from the server: ${list}.`
        : `Magnus left ${conflicts.length} files in ${repoName(target)} alone because Magnus did not write them and they differ from the server: ${list}.`;

    return `${lead} Rename or remove ${conflicts.length === 1 ? "it" : "them"} in the repository, and the next backup will take over.`;
}

/** The folder already holds another server's backup. */
export function otherServerMessage(target: IBackupTarget, server: string): string {
    const place = target.baseFolder === "" ? `The top of ${repoName(target)}` : `The folder ${target.baseFolder} in ${repoName(target)}`;

    return `The backup did not run. ${place} already holds the backup of another server, ${serverHost(server)}. Choose a different folder with Change Where Backups Go.`;
}

/** An automatic run found something a person should look at first. */
export function needsReviewMessage(serverUrl: string, plan: Pick<IBackupPlan, "remove" | "conflicts">): string {
    const reasons: string[] = [];

    if (plan.remove.length > 0) {
        reasons.push(plural(plan.remove.length, "file would be removed", "files would be removed"));
    }
    if (plan.conflicts.length > 0) {
        reasons.push(plural(plan.conflicts.length, "file in the repository would be left alone", "files in the repository would be left alone"));
    }

    const why = reasons.length > 0 ? ` because ${reasons.join(" and ")}` : "";

    return `The automatic backup of ${serverHost(serverUrl)} was not committed${why}. Review it before it goes ahead.`;
}

/** An automatic run found an item that was never backed up, so it waits for a person. */
export function firstBackupNeedsReviewMessage(serverUrl: string): string {
    return `The automatic backup of ${serverHost(serverUrl)} includes an item that has not been backed up before, so it was not committed. Review it before it goes ahead.`;
}

/** A set-up item that is no longer on the server. */
export function rootMissingMessage(serverUrl: string, displaySegments: readonly string[]): string {
    return `Magnus could not find ${displaySegments.join(" / ")} on ${serverHost(serverUrl)}. It may have been renamed or removed. It was left out of this backup, and nothing already in the repository was removed.`;
}

/** The repository has no branch at all. */
export function emptyRepositoryMessage(owner: string, repo: string): string {
    return `${owner}/${repo} has no branches yet, so Magnus cannot back up into it. Add a first file on GitHub (a README is enough), then try again.`;
}

export function protectedBranchMessage(branch: string): string {
    return `The branch ${branch} is protected on GitHub. GitHub may refuse the commits Magnus makes straight to it. You can keep it, or pick another branch.`;
}

export function folderPrompt(serverUrl: string): string {
    return `${serverHost(serverUrl)} will be kept under this folder, following the same structure as the Servers list. Leave it empty to use the top of the repository.`;
}

export function stopConfirmation(displaySegments: readonly string[], target: IBackupTarget): string {
    return `Stop backing up ${displaySegments[displaySegments.length - 1]}? Nothing is deleted from ${repoName(target)}. The files already backed up stay there, and Magnus stops updating them.`;
}

export function stoppedMessage(displaySegments: readonly string[]): string {
    return `${displaySegments[displaySegments.length - 1]} is no longer backed up. Its files are still in the repository.`;
}

/**
 * Why a folder cannot be used: another server already backs up into it, in
 * the same repository and branch, and the two would overwrite each other.
 */
export function folderTakenMessage(otherServerUrl: string, folder: string, suggestion?: string): string {
    const where = folder === "" ? "the top of the repository" : `the folder ${folder}`;
    const instead = suggestion ? `, such as ${suggestion}` : "";

    return `${serverHost(otherServerUrl)} already backs up into ${where} on this branch. Choose another folder${instead}, so the two servers stay apart.`;
}

/**
 * The grey words beside a backed up item in the Servers list, and what its
 * tooltip adds: where the backup goes and when it last ran from this computer.
 */
export function backupRowNote(
    target: IBackupTarget,
    backedUpAt: string | null,
    formatTime: (iso: string) => string = iso => new Date(iso).toLocaleString()
): { description: string; tooltip: string } {
    const where = target.baseFolder === "" ? "at the top of the repository" : `in the folder ${target.baseFolder}`;
    const when = backedUpAt === null
        ? "Not backed up from this computer yet."
        : `Last backed up ${formatTime(backedUpAt)}.`;

    return {
        // No words on the row: they crowded it. The hover says where the backup goes.
        description: "",
        tooltip: `Backed up to ${repoName(target)} on the branch ${target.branch}, ${where}.\n${when}`
    };
}

export function busyMessage(target: IBackupTarget): string {
    return `A backup to ${repoName(target)} is already running. Yours will start when it finishes.`;
}

function minutesUntil(when: Date, now: Date): number {
    return Math.max(1, Math.ceil((when.getTime() - now.getTime()) / 60000));
}

/** A GitHub failure, in words that say what to do. */
export function gitHubErrorMessage(error: GitHubError, target: IBackupTarget, now: Date = new Date()): string {
    const said = error.githubMessage ? ` GitHub said: ${error.githubMessage.replace(/\.$/, "")}.` : "";

    switch (error.kind) {
        case "unauthorized":
            return "GitHub did not accept your sign-in. Sign out of GitHub from the Accounts menu in VS Code, sign in again, then retry the backup.";
        case "forbidden":
            return `GitHub refused the backup. Check that your GitHub account can push to ${repoName(target)} and that the branch ${target.branch} accepts direct commits.${said}`;
        case "rejected":
            return `GitHub refused the commit on the branch ${target.branch}. The branch may have rules that block direct commits. Pick another branch with Change Where Backups Go, or ask the repository owner to allow it.${said}`;
        case "not-found":
            return `GitHub could not find ${repoName(target)} or its branch ${target.branch}. Check that both still exist and that your GitHub account can see them, or choose another place with Change Where Backups Go.`;
        case "conflict":
            return /empty/i.test(error.githubMessage ?? "")
                ? emptyRepositoryMessage(target.owner, target.repo)
                : `GitHub could not take the backup right now.${said} Try again in a moment.`;
        case "rate-limited":
            return error.retryAt
                ? `GitHub is limiting requests right now. Try the backup again in about ${plural(minutesUntil(error.retryAt, now), "minute", "minutes")}.`
                : "GitHub is limiting requests right now. Try the backup again later.";
        case "network":
            return "Magnus could not reach GitHub. Check your internet connection and try again.";
        case "not-fast-forward":
            return `The branch ${target.branch} kept changing on GitHub while Magnus was backing up. Try again in a moment.`;
        case "server":
        default:
            return `GitHub had a problem with the backup.${said} Try again in a moment.`;
    }
}

/**
 * Any failure of a run, for an error message. Before the branch moves,
 * nothing in the repository changes, so every failure can say so.
 */
export function backupErrorMessage(error: unknown, target: IBackupTarget, now: Date = new Date()): string {
    if (error instanceof GitHubError) {
        return `${gitHubErrorMessage(error, target, now)} Nothing was changed in the repository.`;
    }
    if (error instanceof BackupReadError || error instanceof BackupCancelled) {
        return error.message;
    }

    const reason = error instanceof Error ? error.message : String(error);

    return `The backup did not finish: ${reason.replace(/\.$/, "")}. Nothing was changed in the repository.`;
}
