/**
 * Keeping and using undo records against the server.
 *
 * Like pushing, the order matters: read the server, decide, and only then
 * write. Reading, writing and asking the person are passed in, so every step
 * runs in tests against a stand-in server.
 */

import { fingerprint } from "./pendingDecisions";
import { PendingStore } from "./pendingStore";
import { classifyUndo, previousBytes, recordForUndo, UndoInput, UndoRecord } from "./undoHistory";

/** The journal note for an undo, which a backup commit may quote. */
export const UNDO_JOURNAL_NOTE = "Put back an earlier version";

/**
 * Keep a record of one write. Never throws: a write that reached the server
 * has succeeded, whether or not it could be recorded.
 */
export async function rememberWrite(store: PendingStore, input: UndoInput, now: Date, log: (error: unknown) => void = () => undefined): Promise<UndoRecord | null> {
    try {
        return await store.recordWrite(input, now);
    }
    catch (error) {
        log(error);
        return null;
    }
}

export type DirectWriteDeps = {
    store: PendingStore;
    read(contentUrl: string): Promise<Uint8Array>;
    write(contentUrl: string, content: Uint8Array): Promise<void>;
    now(): Date;
    log?(error: unknown): void;
};

export type DirectWriteRequest = Omit<UndoInput, "previous" | "written"> & { content: Uint8Array };

/**
 * Write content straight to the server and remember what it replaced. The
 * earlier content is read first; when it cannot be read the write still
 * happens and nothing is recorded. A failed write throws, as it would
 * without undo.
 */
export async function writeAndRemember(request: DirectWriteRequest, deps: DirectWriteDeps): Promise<UndoRecord | null> {
    let previous: Uint8Array | null = null;

    try {
        previous = await deps.read(request.contentUrl);
    }
    catch {
        previous = null;
    }

    await deps.write(request.contentUrl, request.content);

    if (!previous) {
        return null;
    }

    let written = request.content;

    try {
        written = await deps.read(request.contentUrl);
    }
    catch {
        // Recorded with what was sent. The server most likely kept exactly that.
    }

    return rememberWrite(deps.store, {
        serverUrl: request.serverUrl,
        contentUrl: request.contentUrl,
        displayPath: request.displayPath,
        displayPathKnown: request.displayPathKnown,
        source: request.source,
        note: request.note,
        previous,
        written
    }, deps.now(), deps.log);
}

export type UndoDeps = {
    store: PendingStore;
    read(contentUrl: string): Promise<Uint8Array>;
    write(contentUrl: string, content: Uint8Array): Promise<void>;
    /**
     * Called only when the file changed on the server since the write.
     * Return true to put the earlier version back anyway.
     */
    confirmChanged(record: UndoRecord): Promise<boolean>;
    now(): Date;
    log?(error: unknown): void;
};

export type UndoResult =
    /** The server already held the earlier version. The record was removed. */
    | { kind: "already-undone" }
    /** The file changed on the server and the person left it. */
    | { kind: "declined" }
    /**
     * Put back. `redo` is the record that can undo this undo, when one was
     * kept. `storedDifferently` means the server did not keep the exact bytes.
     */
    | { kind: "undone"; storedDifferently: boolean; redo: UndoRecord | null };

/** Put back what the server held before one write. */
export async function undoWrite(record: UndoRecord, deps: UndoDeps): Promise<UndoResult> {
    const live = await deps.read(record.contentUrl);
    const decision = classifyUndo(record, fingerprint(live));

    if (decision === "already-undone") {
        await deps.store.removeUndo(record.serverUrl, record.id);
        return { kind: "already-undone" };
    }

    if (decision === "changed-since" && !await deps.confirmChanged(record)) {
        return { kind: "declined" };
    }

    const earlier = previousBytes(record);

    // If the write throws, the record stays, so the person can try again.
    await deps.write(record.contentUrl, earlier);

    let stored = earlier;

    try {
        stored = await deps.read(record.contentUrl);
    }
    catch {
        // Recorded with what was sent.
    }

    try {
        await deps.store.removeUndo(record.serverUrl, record.id);
    }
    catch (error) {
        deps.log?.(error);
    }

    // The journal tells Backup to GitHub that this content is the person's own.
    try {
        await deps.store.appendJournal(record.serverUrl, {
            at: deps.now().toISOString(),
            contentUrl: record.contentUrl,
            displayPath: record.displayPath,
            fingerprint: fingerprint(stored),
            via: "push",
            note: UNDO_JOURNAL_NOTE
        });
    }
    catch (error) {
        deps.log?.(error);
    }

    let redo: UndoRecord | null = null;

    try {
        redo = recordForUndo(record, live, stored, deps.now());

        if (redo) {
            await deps.store.saveUndo(redo, deps.now());
        }
    }
    catch (error) {
        deps.log?.(error);
        redo = null;
    }

    return { kind: "undone", storedDifferently: fingerprint(stored) !== record.previousSha256, redo };
}
