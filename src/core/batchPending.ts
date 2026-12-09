/**
 * Push All and Discard All in the Pending view.
 *
 * A batch is every pending change on one server, or in one app or page group
 * of a server. This file decides which changes a batch holds and in what
 * order, runs the pushes one after another, and words what the person sees.
 * Pushing a single change is `pushPending.ts`; a batch only calls it in turn.
 */

import { LocatedRecord, arrangePending } from "./pendingPlaces";

// #region Server names

/** Endings such as `co.uk` or `com.au`, where the main domain keeps three labels. */
const SECOND_LEVEL_LABELS = new Set(["ac", "co", "com", "edu", "gov", "net", "org"]);

type HostParts = { hostname: string; port: string };

function hostParts(serverUrl: string): HostParts {
    const trimmed = serverUrl.trim();
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

    try {
        const url = new URL(withScheme);

        return { hostname: url.hostname.toLowerCase(), port: url.port };
    }
    catch {
        return { hostname: trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "").toLowerCase(), port: "" };
    }
}

function fullHost(parts: HostParts): string {
    return parts.port ? `${parts.hostname}:${parts.port}` : parts.hostname;
}

/** Whether a host is shown as it is: an IP address, localhost, or a name with no dot. */
function isPlainHost(hostname: string): boolean {
    return hostname === "localhost"
        || hostname.startsWith("[")
        || hostname.includes(":")
        || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)
        || !hostname.includes(".");
}

/**
 * The main domain of a server, without its subdomain: `rock.example.org`
 * gives `example.org`, and `rock.church.co.uk` gives `church.co.uk`. An IP
 * address, localhost or a name with no dot is kept as it is, with its port.
 */
export function mainDomain(serverUrl: string): string {
    const parts = hostParts(serverUrl);

    if (isPlainHost(parts.hostname)) {
        return fullHost(parts);
    }

    const labels = parts.hostname.split(".").filter(label => label.length > 0);
    const last = labels[labels.length - 1] ?? "";
    const secondLast = labels[labels.length - 2] ?? "";
    const keep = labels.length >= 3 && last.length === 2 && SECOND_LEVEL_LABELS.has(secondLast) ? 3 : 2;

    return labels.slice(-keep).join(".");
}

/**
 * The server's name in a confirm or a message: its main domain, unless
 * another known server shares that main domain, such as production and a
 * sandbox. Then the full host, so the two can be told apart.
 */
export function serverDisplayName(serverUrl: string, knownServerUrls: readonly string[]): string {
    const own = hostParts(serverUrl);
    const main = mainDomain(serverUrl);
    const sharesMain = knownServerUrls.some(other => {
        const parts = hostParts(other);

        return fullHost(parts) !== fullHost(own) && mainDomain(other) === main;
    });

    return sharesMain ? fullHost(own) : main;
}

// #endregion

// #region What a batch holds

/** A batch: one server's changes, or one group's changes on that server. */
export type BatchScope = { serverUrl: string; group?: { key: string; label: string } };

export type BatchItem<T> = {
    record: T;
    /** The line for this change in a confirm's list: its row's words, and its group when the batch spans groups. */
    line: string;
};

/**
 * The changes a batch holds, in the order the Pending view shows them: each
 * group in turn, then the changes with no group. A group batch holds only
 * that group's changes, listed by their own row words.
 */
export function planBatch<T extends LocatedRecord & { serverUrl: string }>(records: readonly T[], scope: BatchScope): BatchItem<T>[] {
    const { groups, loose } = arrangePending(records.filter(r => r.serverUrl === scope.serverUrl));

    if (scope.group) {
        const group = groups.find(each => each.key === scope.group?.key);

        return (group?.rows ?? []).map(row => ({ record: row.item, line: row.label }));
    }

    return [
        ...groups.flatMap(group => group.rows.map(row => ({ record: row.item, line: `${row.label}  (${group.label})` }))),
        ...loose.map(row => ({ record: row.item, line: row.label }))
    ];
}

/** How many lines a confirm lists before it says how many more there are. */
export const LIST_CAP = 10;

/** The list in a confirm's detail: every line when they fit, otherwise the first few and "and N more". */
export function listLines(lines: readonly string[], cap: number = LIST_CAP): string {
    if (lines.length <= cap) {
        return lines.join("\n");
    }

    const shown = lines.slice(0, cap - 1);

    return [...shown, `and ${lines.length - shown.length} more`].join("\n");
}

function changes(count: number): string {
    return count === 1 ? "1 change" : `${count} changes`;
}

function pendingChanges(count: number): string {
    return count === 1 ? "1 pending change" : `${count} pending changes`;
}

function inGroup(scope: BatchScope): string {
    return scope.group ? ` in ${scope.group.label}` : "";
}

/** The words of a confirm: its question, its detail and the button that goes ahead. */
export type ConfirmText = { message: string; detail: string; confirm: string; cancel?: string };

/** Push All asks once, in one line with no list. Its button is the dialog's first, so Enter pushes. */
export function pushAllConfirm(scope: BatchScope, serverName: string, lines: readonly string[]): ConfirmText {
    const count = lines.length;

    return {
        message: `Push ${changes(count)}${inGroup(scope)} to ${serverName}?`,
        detail: "",
        confirm: "Push"
    };
}

/** Discard All asks once. Keeping the changes is its first button, so Enter keeps them. */
export function discardAllConfirm(scope: BatchScope, serverName: string, lines: readonly string[]): ConfirmText {
    const count = lines.length;

    return {
        message: `Discard ${pendingChanges(count)}${inGroup(scope)} for ${serverName}? This cannot be undone.`,
        detail: "",
        confirm: "Discard",
        cancel: count === 1 ? "Keep My Change" : "Keep My Changes"
    };
}

// #endregion

// #region Running a batch

/** What pushing one change of a batch did. A push that failed throws instead. */
export type BatchItemResult<U> =
    | { kind: "pushed"; storedDifferently: boolean; undo: U | null }
    | { kind: "already-applied" }
    /** The file changed on the server since the change was made. Nothing was written. */
    | { kind: "stale" }
    /** The pending change was gone, for example pushed from another window. */
    | { kind: "missing" };

export type BatchOutcome<T, U = string> = {
    /** Written, with the undo record each write left when one was kept. */
    pushed: { record: T; undo: U | null }[];
    /** The server already had this content. The pending change was cleared. */
    alreadyLive: T[];
    /** Skipped because the server copy changed. Still pending. */
    stale: T[];
    /** Written, but the server stored something other than what was sent. Also in `pushed`. */
    storedDifferently: T[];
    /** The push that failed, after which the batch stopped. Still pending. */
    failed: { record: T; reason: string } | null;
    /** Not tried because the batch stopped. Still pending. */
    notTried: T[];
};

/**
 * Push each change in turn. A change that changed on the server is skipped
 * and the batch goes on. A push that fails for any other reason, such as the
 * network or the server refusing it, stops the batch, so a server in trouble
 * is not asked again for every remaining file.
 */
export async function runBatch<T, U>(
    records: readonly T[],
    pushOne: (record: T) => Promise<BatchItemResult<U>>,
    onStart?: (record: T, index: number) => void
): Promise<BatchOutcome<T, U>> {
    const outcome: BatchOutcome<T, U> = { pushed: [], alreadyLive: [], stale: [], storedDifferently: [], failed: null, notTried: [] };

    for (let index = 0; index < records.length; index++) {
        const record = records[index];

        onStart?.(record, index);

        let result;

        try {
            result = await pushOne(record);
        }
        catch (error) {
            outcome.failed = { record, reason: error instanceof Error ? error.message : String(error) };
            outcome.notTried = records.slice(index + 1);
            break;
        }

        if (result.kind === "pushed") {
            outcome.pushed.push({ record, undo: result.undo });
            if (result.storedDifferently) {
                outcome.storedDifferently.push(record);
            }
        }
        else if (result.kind === "already-applied") {
            outcome.alreadyLive.push(record);
        }
        else if (result.kind === "stale") {
            outcome.stale.push(record);
        }
    }

    return outcome;
}

/** How many changes of a batch are now live: written, or already on the server. */
export function liveCount(outcome: BatchOutcome<unknown, unknown>): number {
    return outcome.pushed.length + outcome.alreadyLive.length;
}

/** Whether a batch needs a notification rather than a quiet status bar message. */
export function batchHasProblems(outcome: BatchOutcome<unknown, unknown>): boolean {
    return outcome.stale.length > 0 || outcome.failed !== null || outcome.storedDifferently.length > 0;
}

// #endregion

// #region What the person sees after

/** The quiet status bar message when every change of a batch went live. */
export function batchPushedMessage(count: number, serverName: string): string {
    return `Pushed ${changes(count)} to ${serverName}.`;
}

/** The status bar item that undoes a batch, while it is offered. */
/**
 * The one notification after a batch that did not all go live, in plain
 * words, such as "6 pushed. 1 needs your review because it changed on the
 * server." `name` turns a change into its file name.
 */
export function batchProblemMessage<T>(outcome: BatchOutcome<T, unknown>, name: (record: T) => string): string {
    const live = liveCount(outcome);
    const parts: string[] = [live > 0 ? `${live} pushed.` : "Nothing was pushed."];
    const stale = outcome.stale.length;

    if (stale > 0) {
        parts.push(stale === 1
            ? "1 needs your review because it changed on the server."
            : `${stale} need your review because they changed on the server.`);
    }
    if (outcome.failed) {
        const notTried = outcome.notTried.length;

        parts.push(`Could not push ${name(outcome.failed.record)}: ${outcome.failed.reason.replace(/[.\s]+$/, "")}. It is still pending.`);
        if (notTried > 0) {
            parts.push(notTried === 1
                ? "1 more was not tried and is still pending."
                : `${notTried} more were not tried and are still pending.`);
        }
    }

    const different = outcome.storedDifferently;

    if (different.length === 1) {
        parts.push(`The server stored ${name(different[0])} differently from what was sent. Open it to check.`);
    }
    else if (different.length > 1) {
        parts.push(`The server stored ${different.length} files differently from what was sent. Open them to check.`);
    }

    return parts.join(" ");
}

/** The status bar message after Discard All. */
export function batchDiscardedMessage(count: number, serverName: string): string {
    return `Discarded ${pendingChanges(count)} for ${serverName}. The server was not changed.`;
}

/** What undoing a batch did, file by file. */
export type BatchUndoOutcome = {
    /** Put back. */
    undone: number;
    /** The server already had the earlier version. */
    alreadyBack: number;
    /** Changed on the server since the push, so left as it is. */
    changedSince: number;
    /** No longer in the Recently Pushed list, for example undone already. */
    gone: number;
    /** Put back, but stored differently by the server. Also counted in `undone`. */
    storedDifferently: number;
    /** The undo that failed, after which the rest were not tried. */
    failed: { name: string; reason: string } | null;
    notTried: number;
};

/** Whether undoing a batch needs a notification rather than a quiet status bar message. */
export function batchUndoHasProblems(outcome: BatchUndoOutcome): boolean {
    return outcome.changedSince > 0 || outcome.gone > 0 || outcome.failed !== null || outcome.storedDifferently > 0;
}

function files(count: number): string {
    return count === 1 ? "1 file" : `${count} files`;
}

/** One summary after undoing a batch. */
export function batchUndoMessage(outcome: BatchUndoOutcome): string {
    const back = outcome.undone + outcome.alreadyBack;
    const parts: string[] = [back > 0 ? `Put back the earlier version of ${files(back)}.` : "Nothing was put back."];

    if (outcome.changedSince > 0) {
        parts.push(outcome.changedSince === 1
            ? "1 was left as it is because it changed on the server after the push. Undo it from Recently Pushed to compare."
            : `${outcome.changedSince} were left as they are because they changed on the server after the push. Undo them from Recently Pushed to compare.`);
    }
    if (outcome.gone > 0) {
        parts.push(outcome.gone === 1
            ? "1 was no longer in Recently Pushed, so there was nothing to undo for it."
            : `${outcome.gone} were no longer in Recently Pushed, so there was nothing to undo for them.`);
    }
    if (outcome.failed) {
        parts.push(`Could not put back ${outcome.failed.name}: ${outcome.failed.reason.replace(/[.\s]+$/, "")}.`);
        if (outcome.notTried > 0) {
            parts.push(outcome.notTried === 1 ? "1 more was not tried." : `${outcome.notTried} more were not tried.`);
        }
    }
    if (outcome.storedDifferently > 0) {
        parts.push(outcome.storedDifferently === 1
            ? "The server stored 1 of them differently from what was sent. Open it to check."
            : `The server stored ${outcome.storedDifferently} of them differently from what was sent. Open them to check.`);
    }

    return parts.join(" ");
}

// #endregion
