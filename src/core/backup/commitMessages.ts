/**
 * Commit messages and the confirmation text for Backup to GitHub.
 *
 * A run makes up to two commits. The developer's own pushes come first:
 *
 *   Magnus push: rock.example.org App - Jays Junkyard, 3 pages (6 files)
 *
 * then everything else the server changed, attributed to Magnus:
 *
 *   Magnus catch-up: App - Jays Junkyard (rock.example.org), 4 changed, 1 added
 *   Magnus initial backup: App - Jays Junkyard (rock.example.org), 319 files
 *
 * Subjects stay within 72 characters by shortening the scope. The body lists
 * each file under its top folder, marked changed, added or removed, with a
 * one-line note when there is one. There are no trailers.
 */

import { compareText } from "./backupPaths";

export const MAX_SUBJECT_LENGTH = 72;
/**
 * Catch-up subjects name the item and the server before the counts, and may
 * run this long so a name is not cut short. A list that truncates the line
 * then hides the counts, which the body repeats, and not the name.
 */
export const MAX_CATCH_UP_SUBJECT_LENGTH = 100;
/** More lines than this in a body are summarised as "and N more files". */
export const MAX_BODY_FILES = 200;

export type FileChangeKind = "changed" | "added" | "removed";

export interface ICommitFileLine {
    /** Path relative to the backup folder. */
    path: string;
    kind: FileChangeKind;
    /** One line from the agent or developer, shown beside the file. */
    note?: string;
}

/** How to count the larger things a developer pushed, such as pages. */
export interface ICommitUnits {
    singular: string;
    plural: string;
    /** The unit a file belongs to, or null when it belongs to none. */
    keyOf(path: string): string | null;
}

export interface IDeveloperCommitInput {
    /** Server host, e.g. `rock.example.org`. */
    host: string;
    /** What was backed up, from `scopeLabel`. */
    scope: string;
    files: readonly ICommitFileLine[];
    units?: ICommitUnits;
    /** The items this run covers. The subject names only the ones the pushed files belong to. */
    scopes?: readonly ICommitScope[];
    /** The developer who pushed. Magnus is the author; the developer is named as co-author. */
    pushedBy?: { name: string; email: string };
}

/** One backed-up item, such as a mobile app, as a commit subject names it. */
export interface ICommitScope {
    /** The item's name as the Servers list shows it. */
    name: string;
    /** Its folder relative to the backup folder; "" is the whole folder. */
    prefix: string;
    /** True when no earlier backup wrote any file for this item. */
    first: boolean;
}

export interface ICatchUpCommitInput {
    host: string;
    files: readonly ICommitFileLine[];
    /** The items this run covers. The subject names the ones the files belong to. */
    scopes?: readonly ICommitScope[];
}

/** Where a backup goes. */
export interface IBackupTarget {
    owner: string;
    repo: string;
    branch: string;
    /** Normalised backup folder; "" is the top of the repository. */
    baseFolder: string;
}

/** The counts the confirmation describes. Any plan from `planBackup` fits. */
export interface IBackupPlanCounts {
    add: readonly unknown[];
    update: readonly unknown[];
    remove: readonly unknown[];
    conflicts: readonly { path: string }[];
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
}

function oneLine(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

/** The host of a server URL, lowercased, or the text itself if it is not a URL. */
export function serverHost(serverUrl: string): string {
    try {
        return new URL(serverUrl.includes("://") ? serverUrl : `https://${serverUrl}`).host.toLowerCase();
    }
    catch {
        return serverUrl.trim();
    }
}

/** A short name for what a run backed up: the last display name of each root. */
export function scopeLabel(scopeRoots: readonly (readonly string[])[]): string {
    const names = scopeRoots.filter(r => r.length > 0).map(r => oneLine(r[r.length - 1]));

    if (names.length === 0) {
        return "";
    }

    return names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;
}

/** Shorten `text` to `max` characters, ending in an ellipsis when cut. */
function shorten(text: string, max: number): string {
    if (text.length <= max) {
        return text;
    }

    return max <= 1 ? "" : `${text.substring(0, max - 1).trimEnd()}…`;
}

/** `prefix` + scope + `suffix`, with the scope shortened (or dropped) to fit. */
function fitSubject(prefix: string, scope: string, suffix: string, max: number = MAX_SUBJECT_LENGTH): string {
    const room = max - prefix.length - suffix.length - 1;

    if (scope === "" || room < 8) {
        return shorten(`${prefix}${suffix}`, max);
    }

    return `${prefix} ${shorten(scope, room)}${suffix}`;
}

function sortLines(files: readonly ICommitFileLine[]): ICommitFileLine[] {
    return [...files].sort((a, b) => compareText(a.path, b.path));
}

/**
 * The body: files grouped under the folder level just below what they all
 * share, so one app's changes read as "Blocks", "Pages" and so on.
 */
export function commitBody(files: readonly ICommitFileLine[]): string {
    if (files.length === 0) {
        return "";
    }

    const sorted = sortLines(files);
    const folders = sorted.map(f => f.path.split("/").slice(0, -1));
    let common = folders[0];

    for (const folder of folders) {
        let i = 0;

        while (i < common.length && i < folder.length && common[i] === folder[i]) {
            i++;
        }
        common = common.slice(0, i);
    }

    const groups = new Map<string, string[]>();
    const shown = sorted.slice(0, MAX_BODY_FILES);

    for (const file of shown) {
        const levels = file.path.split("/");
        const rest = levels.slice(common.length);
        const group = rest.length > 1 ? [...common, rest[0]].join("/") : common.join("/");
        const relative = rest.length > 1 ? rest.slice(1).join("/") : rest.join("/");
        const note = file.note && oneLine(file.note) !== "" ? ` (${oneLine(file.note)})` : "";
        const lines = groups.get(group) ?? [];

        lines.push(`- ${file.kind}: ${relative}${note}`);
        groups.set(group, lines);
    }

    const blocks = [...groups.entries()].map(([group, lines]) => `${group === "" ? "Top of the backup folder" : group}\n${lines.join("\n")}`);

    if (sorted.length > shown.length) {
        blocks.push(`And ${plural(sorted.length - shown.length, "more file", "more files")}.`);
    }

    return blocks.join("\n\n");
}

function withBody(subject: string, files: readonly ICommitFileLine[]): string {
    const body = commitBody(files);

    return body === "" ? `${subject}\n` : `${subject}\n\n${body}\n`;
}

/**
 * The developer commit: what this developer pushed to the server. The subject
 * names the items the pushed files belong to, not everything that is backed up:
 *
 *   Magnus push: Rock Community (example.org), 2 pages
 *   Magnus push: Fix the header spacing (example.org)
 *
 * The second form is one change that carries a note.
 */
export function developerCommitMessage(input: IDeveloperCommitInput): string {
    let amount = plural(input.files.length, "file", "files");

    if (input.units) {
        const keys = new Set<string>();

        for (const file of input.files) {
            const key = input.units.keyOf(file.path);

            if (key !== null) {
                keys.add(key);
            }
        }

        if (keys.size > 0) {
            amount = plural(keys.size, input.units.singular, input.units.plural);
        }
    }

    const names = touchedScopes(input.files, input.scopes ?? []).map(scope => oneLine(scope.name)).filter(name => name !== "");
    const label = names.length === 0
        ? oneLine(input.scope)
        : names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;

    // One change with a note: the note says more than a count would.
    const note = input.files.length === 1 ? oneLine(input.files[0].note ?? "") : "";
    const subject = note !== ""
        ? fitSubject("Magnus push:", note, ` (${input.host})`)
        : fitSubject("Magnus push:", label, ` (${input.host}), ${amount}`);
    const message = withBody(subject, input.files);

    return input.pushedBy
        ? `${message}\nCo-authored-by: ${oneLine(input.pushedBy.name)} <${input.pushedBy.email.trim()}>\n`
        : message;
}

/** The scopes that hold at least one of the files, each file counted under its deepest scope. */
function touchedScopes(files: readonly ICommitFileLine[], scopes: readonly ICommitScope[]): ICommitScope[] {
    const holds = (scope: ICommitScope, path: string): boolean =>
        scope.prefix === "" || path === scope.prefix || path.startsWith(`${scope.prefix}/`);
    const touched = new Set<ICommitScope>();

    for (const file of files) {
        const deepest = scopes
            .filter(scope => holds(scope, file.path))
            .sort((a, b) => b.prefix.length - a.prefix.length)[0];

        if (deepest) {
            touched.add(deepest);
        }
    }

    return scopes.filter(scope => touched.has(scope));
}

/**
 * The catch-up commit: everything else that changed on the server. The
 * subject names what was backed up and the server it came from:
 *
 *   Magnus initial backup: Rock Community (rock.example.org), 319 files
 *   Magnus catch-up: Rock Community (rock.example.org), 4 changed, 1 added
 *
 * It is an initial backup when no earlier backup wrote anything for the items
 * the files belong to. With no files it describes a commit
 * that only updates the manifest.
 */
export function catchUpCommitMessage(input: ICatchUpCommitInput): string {
    const count = (kind: FileChangeKind): number => input.files.filter(f => f.kind === kind).length;
    const parts = (["changed", "added", "removed"] as FileChangeKind[])
        .filter(kind => count(kind) > 0)
        .map(kind => `${count(kind)} ${kind}`);
    const touched = touchedScopes(input.files, input.scopes ?? []);
    const names = touched.map(scope => oneLine(scope.name)).filter(name => name !== "");

    if (names.length === 0) {
        const suffix = parts.length > 0 ? `, ${parts.join(", ")}` : ", backup list updated";

        return withBody(shorten(`Magnus catch-up: ${input.host}${suffix}`, MAX_SUBJECT_LENGTH), input.files);
    }

    const label = names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;
    const initial = touched.every(scope => scope.first);
    const subject = initial
        ? fitSubject("Magnus initial backup:", label, ` (${input.host}), ${plural(input.files.length, "file", "files")}`, MAX_CATCH_UP_SUBJECT_LENGTH)
        : fitSubject("Magnus catch-up:", label, ` (${input.host}), ${parts.join(", ")}`, MAX_CATCH_UP_SUBJECT_LENGTH);

    return withBody(subject, input.files);
}

function where(target: IBackupTarget): string {
    const folder = target.baseFolder === "" ? "at the top of the repository" : `under folder ${target.baseFolder}`;

    return `in ${target.owner}/${target.repo} on branch ${target.branch}, ${folder}`;
}

function listPaths(paths: readonly string[]): string {
    const shown = paths.slice(0, 3).join(", ");

    return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

/**
 * The confirmation shown before committing, in plain sentences, e.g.
 * "Add 312 files and change 4 in owner/repo on branch main, under folder x."
 */
export function summarizeBackup(target: IBackupTarget, plan: IBackupPlanCounts): string {
    const verbs: [string, number][] = [["Add", plan.add.length], ["change", plan.update.length], ["remove", plan.remove.length]];
    const active = verbs.filter(([, n]) => n > 0);
    const sentences: string[] = [];

    if (active.length === 0) {
        sentences.push(`Nothing to change ${where(target)}.`);
    }
    else {
        const phrases = active.map(([verb, n], i) => {
            const word = i === 0 ? verb.charAt(0).toUpperCase() + verb.substring(1).toLowerCase() : verb.toLowerCase();

            return i === 0 ? `${word} ${plural(n, "file", "files")}` : `${word} ${n}`;
        });
        const joined = phrases.length === 1
            ? phrases[0]
            : `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}`;

        sentences.push(`${joined} ${where(target)}.`);
    }

    if (plan.remove.length > 0) {
        sentences.push(plan.remove.length === 1
            ? "The file to remove was written by an earlier backup and is no longer on the server."
            : `The ${plan.remove.length} files to remove were written by an earlier backup and are no longer on the server.`);
    }

    if (plan.conflicts.length > 0) {
        const paths = listPaths(plan.conflicts.map(c => c.path));

        sentences.push(plan.conflicts.length === 1
            ? `1 file already in the folder was not written by Magnus and differs from the server, so it will be left alone: ${paths}.`
            : `${plan.conflicts.length} files already in the folder were not written by Magnus and differ from the server, so they will be left alone: ${paths}.`);
    }

    return sentences.join(" ");
}
