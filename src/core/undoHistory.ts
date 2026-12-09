/**
 * Undo Last Push, as pure functions.
 *
 * Each time Magnus writes a file's content to the server it has just read
 * what was there before. That earlier content is kept on this computer as an
 * undo record, one per write, so a person can put it back. Nothing here
 * touches disk or network: the store keeps the records, and the steps that
 * read and write the server take their reading and writing as arguments.
 *
 * Agents never undo: the `magnus` command records its direct writes but has
 * no command that puts anything back.
 */

import { randomBytes } from "crypto";
import { fileNameForContentUrl, normalizeServer } from "./itemUris";
import { fingerprint } from "./pendingDecisions";
import { hasKnownPlace, pendingRowPlace } from "./pendingPlaces";

export const UNDO_RECORD_VERSION = 1;

/** How many records each server keeps. Older ones are removed. */
export const UNDO_KEEP_PER_SERVER = 20;

/** How long a record is kept, in days. */
export const UNDO_KEEP_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The largest file, before or after the write, that is kept. A record holds
 * both versions, so a bigger file is not recorded at all.
 */
export const UNDO_MAX_CONTENT_BYTES = 2 * 1024 * 1024;

/** How the write reached the server. */
export type UndoSource = "push" | "direct save" | "cli" | "undo";

const SOURCES: readonly UndoSource[] = ["push", "direct save", "cli", "undo"];

export type UndoRecord = {
    version: number;
    /** 16 lowercase hex characters, random. */
    id: string;
    /** `scheme://authority` of the server, normalized. */
    serverUrl: string;
    /** The web URL that reads and writes the file. */
    contentUrl: string;
    /** Readable location, as pending changes carry it. */
    displayPath: string;
    /** False when `displayPath` is only the file name. Absent means known. */
    displayPathKnown?: boolean;
    /** What the server held before the write, base64. */
    previousBase64: string;
    previousSha256: string;
    /**
     * What the server held right after the write, base64. Kept so the
     * Recently Pushed list can show what changed.
     */
    writtenBase64: string;
    writtenSha256: string;
    /** When the write happened. */
    at: string;
    source: UndoSource;
    /** The pending change's note, when it had one. */
    note?: string;
};

export type UndoInput = {
    serverUrl: string;
    contentUrl: string;
    displayPath: string;
    displayPathKnown?: boolean;
    /** What the server held before. Null when it could not be read. */
    previous: Uint8Array | null;
    /** What the server holds after the write. */
    written: Uint8Array;
    source: UndoSource;
    note?: string;
};

export function newUndoId(): string {
    return randomBytes(8).toString("hex");
}

/**
 * The record to keep for one write, or null when there is nothing worth
 * keeping: the earlier content could not be read, the write changed nothing,
 * or either version is too big.
 */
export function buildUndoRecord(input: UndoInput, now: Date, id: string = newUndoId()): UndoRecord | null {
    if (!input.previous) {
        return null;
    }
    if (input.previous.byteLength > UNDO_MAX_CONTENT_BYTES || input.written.byteLength > UNDO_MAX_CONTENT_BYTES) {
        return null;
    }

    const previousSha256 = fingerprint(input.previous);
    const writtenSha256 = fingerprint(input.written);

    if (previousSha256 === writtenSha256) {
        return null;
    }

    const note = input.note?.trim();

    return {
        version: UNDO_RECORD_VERSION,
        id,
        serverUrl: normalizeServer(input.serverUrl),
        contentUrl: input.contentUrl,
        displayPath: input.displayPath,
        ...(input.displayPathKnown === false ? { displayPathKnown: false } : {}),
        previousBase64: Buffer.from(input.previous).toString("base64"),
        previousSha256,
        writtenBase64: Buffer.from(input.written).toString("base64"),
        writtenSha256,
        at: now.toISOString(),
        source: input.source,
        ...(note ? { note } : {})
    };
}

/** Parse a stored record, or null when the file is not one we can use. */
export function parseUndoRecord(json: string): UndoRecord | null {
    let value: unknown;

    try {
        value = JSON.parse(json);
    }
    catch {
        return null;
    }

    if (!value || typeof value !== "object") {
        return null;
    }

    const record = value as Record<string, unknown>;
    const strings = ["id", "serverUrl", "contentUrl", "displayPath", "previousBase64", "previousSha256", "writtenBase64", "writtenSha256", "at"];

    if (record.version !== UNDO_RECORD_VERSION || strings.some(key => typeof record[key] !== "string")) {
        return null;
    }
    if (!/^[a-f0-9]{16}$/.test(record.id as string) || !SOURCES.includes(record.source as UndoSource) || Number.isNaN(Date.parse(record.at as string))) {
        return null;
    }
    if (record.displayPathKnown !== undefined && typeof record.displayPathKnown !== "boolean") {
        delete record.displayPathKnown;
    }
    if (record.note !== undefined && typeof record.note !== "string") {
        delete record.note;
    }
    // A record can only ever be put back on the server it names.
    if (!(record.contentUrl as string).toLowerCase().startsWith(`${normalizeServer(record.serverUrl as string)}/`)) {
        return null;
    }

    return value as UndoRecord;
}

export function previousBytes(record: UndoRecord): Uint8Array {
    return new Uint8Array(Buffer.from(record.previousBase64, "base64"));
}

export function writtenBytes(record: UndoRecord): Uint8Array {
    return new Uint8Array(Buffer.from(record.writtenBase64, "base64"));
}

/** Newest first. A tie on time keeps a stable order by id. */
export function newestFirst(a: UndoRecord, b: UndoRecord): number {
    return Date.parse(b.at) - Date.parse(a.at) || b.id.localeCompare(a.id);
}

/**
 * Which records to keep and which to remove: per server, the newest
 * `UNDO_KEEP_PER_SERVER`, and none older than `UNDO_KEEP_DAYS`.
 */
export function planUndoRetention(records: readonly UndoRecord[], now: Date): { keep: UndoRecord[]; remove: UndoRecord[] } {
    const oldest = now.getTime() - UNDO_KEEP_DAYS * DAY_MS;
    const perServer = new Map<string, number>();
    const keep: UndoRecord[] = [];
    const remove: UndoRecord[] = [];

    for (const record of [...records].sort(newestFirst)) {
        const kept = perServer.get(record.serverUrl) ?? 0;

        if (Date.parse(record.at) < oldest || kept >= UNDO_KEEP_PER_SERVER) {
            remove.push(record);
            continue;
        }

        perServer.set(record.serverUrl, kept + 1);
        keep.push(record);
    }

    return { keep, remove };
}

export type UndoDecision =
    /** The server still holds exactly what that write put there. Safe to put back. */
    | "clean"
    /** The server already holds the earlier content. Nothing to write. */
    | "already-undone"
    /** The file changed on the server since that write. Needs a person. */
    | "changed-since";

/** Decide what Undo may do, from what the server holds now. */
export function classifyUndo(record: UndoRecord, liveSha256: string): UndoDecision {
    if (liveSha256 === record.writtenSha256) {
        return "clean";
    }

    return liveSha256 === record.previousSha256 ? "already-undone" : "changed-since";
}

/**
 * The write a person undoes for a file: the newest record for it. A record
 * that was undone is removed at once, and the undo itself is recorded, so the
 * newest record is never one that was already undone, and undoing twice puts
 * the later version back.
 */
export function latestUndoable(records: readonly UndoRecord[], serverUrl: string, contentUrl: string): UndoRecord | undefined {
    const server = normalizeServer(serverUrl);

    return records.filter(r => r.serverUrl === server && r.contentUrl === contentUrl).sort(newestFirst)[0];
}

/**
 * The record that remembers an undo: it can put back what the undo replaced.
 * Null when the undo changed nothing worth keeping.
 */
export function recordForUndo(undone: UndoRecord, replaced: Uint8Array, stored: Uint8Array, now: Date, id: string = newUndoId()): UndoRecord | null {
    return buildUndoRecord({
        serverUrl: undone.serverUrl,
        contentUrl: undone.contentUrl,
        displayPath: undone.displayPath,
        displayPathKnown: undone.displayPathKnown,
        previous: replaced,
        written: stored,
        source: "undo"
    }, now, id);
}

// #region Comparing versions

/** The documents a comparison of one write can show. */
export type UndoSide = "before" | "after" | "now" | "earlier";

/** The folder each side shows in breadcrumbs, ahead of the file name. */
export const UNDO_FOLDERS: Record<UndoSide, string> = {
    before: "Before",
    after: "After",
    now: "On the server now",
    earlier: "Earlier version"
};

/** The path of one side, such as `/Before/content.lava`. */
export function undoSidePath(side: UndoSide, fileName: string): string {
    return `/${UNDO_FOLDERS[side]}/${fileName}`;
}

/** The side a path names, or null. */
export function undoSideFrom(path: string): UndoSide | null {
    const folder = path.split("/")[1] ?? "";
    const side = (Object.keys(UNDO_FOLDERS) as UndoSide[]).find(each => UNDO_FOLDERS[each] === folder);

    return side ?? null;
}

/** The query that names one record: its server and its id. */
export function undoQuery(record: { serverUrl: string; id: string }): string {
    return `server=${encodeURIComponent(record.serverUrl)}&id=${encodeURIComponent(record.id)}`;
}

/** The server and id a query names, or null. */
export function undoRefFrom(query: string): { serverUrl: string; id: string } | null {
    const values = new Map<string, string>();

    for (const part of query.split("&")) {
        const cut = part.indexOf("=");

        if (cut > 0) {
            try {
                values.set(part.substring(0, cut), decodeURIComponent(part.substring(cut + 1)));
            }
            catch {
                // Skip a part that is not encoded properly.
            }
        }
    }

    const serverUrl = values.get("server");
    const id = values.get("id");

    return serverUrl && id && /^[a-f0-9]{16}$/.test(id) ? { serverUrl, id } : null;
}

// #endregion

// #region Words

/** How long ago, in plain words, such as "5 minutes ago". */
export function timeAgo(iso: string, now: Date): string {
    const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60000));

    if (minutes < 1) {
        return "just now";
    }
    if (minutes < 60) {
        return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
    }

    const hours = Math.floor(minutes / 60);

    if (hours < 24) {
        return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
    }

    const days = Math.floor(hours / 24);

    return days === 1 ? "yesterday" : `${days} days ago`;
}

/** How long ago, as short as it can be said: "now", "3m", "2h", "5d". For a row with little room. */
export function shortAgo(iso: string, now: Date): string {
    const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60000));

    if (minutes < 1) {
        return "now";
    }
    if (minutes < 60) {
        return `${minutes}m`;
    }

    const hours = Math.floor(minutes / 60);

    return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function hostOf(serverUrl: string): string {
    return serverUrl.replace(/^[a-z]+:\/\//i, "");
}

export function undoFileName(record: UndoRecord): string {
    return fileNameForContentUrl(record.contentUrl);
}

/**
 * The words on one row of the Recently Pushed list. The label is the file
 * and the place below its app, as a pending row shows them, so the file name
 * stays in view. The description says how long ago, marks a row that is
 * itself an undo, and then names the app and page a pending row would be
 * grouped under. With more than one server in the list, it names the server
 * too.
 */
export function recentRowText(record: UndoRecord, now: Date, manyServers: boolean, undone: boolean = false): { label: string; description: string; tooltip: string } {
    const known = hasKnownPlace(record);
    const place = known ? pendingRowPlace(record.displayPath) : null;
    const label = place ? place.label : undoFileName(record);
    const ago = timeAgo(record.at, now);
    const short = shortAgo(record.at, now);
    const parts = [undone ? `undone  ·  ${short}` : short];

    if (place?.group) {
        parts.push(place.group.label);
    }
    if (manyServers) {
        parts.push(hostOf(record.serverUrl));
    }

    const description = parts.join("  ·  ");
    const how: Record<UndoSource, string> = {
        "push": "Pushed from the Pending list",
        "direct save": "Saved in Direct mode",
        "cli": "Written by an AI agent in Direct mode",
        "undo": "An earlier version put back"
    };
    const lines = [known ? record.displayPath : undoFileName(record), `${how[record.source]} on ${hostOf(record.serverUrl)}, ${ago}.`];

    if (record.note) {
        lines.push(record.note);
    }
    lines.push(undone
        ? "Undone: the server has the earlier version. Redo makes your change live again."
        : "Click to see what changed. Undo puts back the version from before.");

    return { label, description, tooltip: lines.join("\n\n") };
}

/** One row of the Recently Pushed list: a file's newest write, and whether it stands undone. */
export type RecentRow = { record: UndoRecord; undone: boolean };

/**
 * The rows of the Recently Pushed list: one per file, newest first. A file
 * shows its newest record, since that is the one Undo acts on. It stands
 * undone when its newest records are an odd run of undos: one undo put the
 * earlier version back, a second made the change live again, and so on.
 */
export function recentRows(records: readonly UndoRecord[]): RecentRow[] {
    const byFile = new Map<string, UndoRecord[]>();

    for (const record of [...records].sort(newestFirst)) {
        const key = `${record.serverUrl}\n${record.contentUrl}`;
        const list = byFile.get(key) ?? [];

        list.push(record);
        byFile.set(key, list);
    }

    return [...byFile.values()].map(list => {
        let undos = 0;

        while (undos < list.length && list[undos].source === "undo") {
            undos++;
        }

        return { record: list[0], undone: undos % 2 === 1 };
    });
}

export function undoneMessage(fileName: string, pendingWaiting: boolean): string {
    return pendingWaiting
        ? `Put back the earlier version of ${fileName}. Your pending change for it is still waiting.`
        : `Put back the earlier version of ${fileName}.`;
}

export function alreadyUndoneMessage(fileName: string): string {
    return `The server already has the earlier version of ${fileName}. Nothing was changed.`;
}

export function nothingToUndoMessage(fileName: string): string {
    return `Magnus has nothing to undo for ${fileName}.`;
}

export function notSignedInUndoMessage(host: string): string {
    return `Magnus is not signed in to ${host}, so nothing was put back. Open the server in the Servers list to sign in, then try again.`;
}

export function undoFailedMessage(fileName: string, reason: string): string {
    return `Magnus could not put back the earlier version of ${fileName}: ${reason}`;
}

export function undoStoredDifferentlyMessage(fileName: string): string {
    return `The earlier version of ${fileName} was put back, but the server stored it differently from what was sent. Open the file to check it.`;
}

export function changedSinceQuestion(fileName: string): string {
    return `${fileName} was changed on the server after this push. Put the earlier version back anyway?`;
}

export function changedSinceDetail(pendingWaiting: boolean): string {
    const lines = ["Compare the two sides. Putting the earlier version back replaces what is on the server now."];

    if (pendingWaiting) {
        lines.push("A pending change for this file is still waiting. Putting the earlier version back does not change it.");
    }

    return lines.join("\n\n");
}

/** The diff tab title for a write in the Recently Pushed list. */
export function beforeAfterTitle(fileName: string): string {
    return `${fileName} (Before ↔ After)`;
}

/** The diff tab title when the server changed since the write. */
export function serverNowEarlierTitle(fileName: string): string {
    return `${fileName} (Server Now ↔ Earlier Version)`;
}

// #endregion
