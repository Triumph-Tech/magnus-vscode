/**
 * Pushing one pending change to the server.
 *
 * The steps are fixed and the order matters: read the server again, decide,
 * and only then write. Reading, writing and asking the person are passed in,
 * so the whole sequence runs in tests against a stand-in server.
 */

import { classifyPush, fingerprint, proposedBytes } from "./pendingDecisions";
import { PendingStore } from "./pendingStore";
import { UndoRecord } from "./undoHistory";
import { rememberWrite } from "./undoWrite";

export type PushDeps = {
    store: PendingStore;
    read(contentUrl: string): Promise<Uint8Array>;
    write(contentUrl: string, content: Uint8Array): Promise<void>;
    /**
     * Called only when the file changed on the server since the change was
     * made. Return true to overwrite it. The editor's normal push returns
     * false here, after noting the change as out of date, and a separate
     * "push mine anyway" step returns true once the person has confirmed.
     */
    confirmStale(displayPath: string): Promise<boolean>;
    now(): Date;
    /** Told when the write could not be remembered for Undo. The push still counts. */
    log?(error: unknown): void;
};

export type PushResult =
    /** The pending change no longer exists. */
    | { kind: "missing" }
    /** The server already held the proposal. Nothing was written. */
    | { kind: "already-applied" }
    /** The file changed on the server and the person did not overwrite it. */
    | { kind: "declined" }
    /**
     * Written. `storedDifferently` means the server did not keep the exact
     * bytes. `undo` is the record that can put back what was replaced, when
     * one was kept.
     */
    | { kind: "pushed"; storedDifferently: boolean; undo: UndoRecord | null };

export async function pushPending(id: string, deps: PushDeps): Promise<PushResult> {
    const record = await deps.store.readPending(id);

    if (!record) {
        return { kind: "missing" };
    }

    const proposed = proposedBytes(record);
    const proposedPrint = fingerprint(proposed);
    const live = await deps.read(record.contentUrl);
    const decision = classifyPush(record.baseFingerprint, fingerprint(live), proposedPrint);

    if (decision === "already-applied") {
        await deps.store.removePending(record.id);
        return { kind: "already-applied" };
    }

    if (decision === "stale" && !await deps.confirmStale(record.displayPath)) {
        return { kind: "declined" };
    }

    // If the write throws, the pending change stays exactly as it was.
    await deps.write(record.contentUrl, proposed);

    const stored = await deps.read(record.contentUrl);
    const storedPrint = fingerprint(stored);

    await deps.store.appendJournal(record.serverUrl, {
        at: deps.now().toISOString(),
        contentUrl: record.contentUrl,
        displayPath: record.displayPath,
        fingerprint: storedPrint,
        via: "push",
        note: record.note
    });
    await deps.store.removePending(record.id);

    const undo = await rememberWrite(deps.store, {
        serverUrl: record.serverUrl,
        contentUrl: record.contentUrl,
        displayPath: record.displayPath,
        displayPathKnown: record.displayPathKnown,
        previous: live,
        written: stored,
        source: "push",
        note: record.note
    }, deps.now(), deps.log);

    return { kind: "pushed", storedDifferently: storedPrint !== proposedPrint, undo };
}
