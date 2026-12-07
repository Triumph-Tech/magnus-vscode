/**
 * Who a backed-up change belongs to.
 *
 * The push journal (`PendingStore.appendJournal`) records each write this
 * computer made to the server: the content URL and the sha256 `fingerprint` of
 * what the server stored afterwards, plus an optional one-line note. A change
 * belongs to the developer when the content being backed up is exactly what
 * their newest journal entry for that content URL says they left there.
 * Everything else (a teammate's edit, a change made in Rock itself, a removal)
 * is Magnus catching the repository up with the server.
 */

import type { JournalEntry } from "../pendingStore";
import { contentKey } from "./backupPaths";

/** A planned add or update, with the sha256 of the bytes being backed up. */
export interface IAttributableChange {
    path: string;
    contentUrl: string;
    /** sha256 hex of the backed-up content, comparable with a journal fingerprint. */
    sha256: string;
}

export interface IAttribution<T extends IAttributableChange> {
    /** Changes matching the developer's newest push, each with that journal entry. */
    developer: { change: T; entry: JournalEntry }[];
    magnus: T[];
    /** The journal entries matched above, one per developer change. */
    consumed: JournalEntry[];
}

/** The newest entry per content URL. Later array position wins a tie on `at`. */
function newestEntries(journal: readonly JournalEntry[]): Map<string, JournalEntry> {
    const newest = new Map<string, JournalEntry>();

    for (const entry of journal) {
        if (!entry || typeof entry.contentUrl !== "string" || typeof entry.fingerprint !== "string") {
            continue;
        }

        const key = contentKey(entry.contentUrl);
        const current = newest.get(key);

        if (!current || (entry.at ?? "") >= (current.at ?? "")) {
            newest.set(key, entry);
        }
    }

    return newest;
}

/**
 * Split planned adds and updates into the developer's and Magnus's. Removals
 * are never the developer's, so the caller adds them to the Magnus side.
 * Content URLs are compared without scheme and host, so `http://` and
 * `https://` spellings of the same server agree.
 */
export function splitAttribution<T extends IAttributableChange>(
    changes: readonly T[],
    journal: readonly JournalEntry[]
): IAttribution<T> {
    const newest = newestEntries(journal);
    const result: IAttribution<T> = { developer: [], magnus: [], consumed: [] };

    for (const change of changes) {
        const entry = newest.get(contentKey(change.contentUrl));

        if (entry && entry.fingerprint.toLowerCase() === change.sha256.toLowerCase()) {
            result.developer.push({ change, entry });
            result.consumed.push(entry);
        }
        else {
            result.magnus.push(change);
        }
    }

    return result;
}
