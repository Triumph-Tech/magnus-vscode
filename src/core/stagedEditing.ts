/**
 * What Save and Open mean for a cloud-mode file, by the server's mode.
 *
 * The mode covers the whole editing experience, not one file. In staging mode
 * (stored as "propose") a save is held as a pending change and the file opens
 * showing that held version. In direct mode a save goes to the server, as cloud
 * mode always did. The same switch decides what the `magnus` command does, so a
 * person's edits and an agent's are gated alike.
 */

import { normalizeServer } from "./itemUris";
import { buildProposal, PendingRecord, proposedBytes } from "./pendingDecisions";
import { hasKnownPlace } from "./pendingPlaces";
import { PendingStore } from "./pendingStore";

export type SaveRequest = {
    serverUrl: string;
    contentUrl: string;
    displayPath: string;
    /** False when `displayPath` is only the file name. Absent means known. */
    displayPathKnown?: boolean;
    content: Uint8Array;
    readLive(contentUrl: string): Promise<Uint8Array>;
    now(): Date;
};

export type SaveOutcome =
    /** Direct mode: nothing was held, and the caller writes to the server. */
    | { kind: "write-live" }
    /** Held as a pending change. `first` is false when it replaced one already waiting. */
    | { kind: "held"; first: boolean; record: PendingRecord }
    /** The saved content is what the server has, so nothing is waiting any more. */
    | { kind: "matches-live"; cleared: boolean };

async function findRecord(store: PendingStore, serverUrl: string, contentUrl: string): Promise<PendingRecord | null> {
    const server = normalizeServer(serverUrl);

    return (await store.listPending()).find(r => r.serverUrl === server && r.contentUrl === contentUrl) ?? null;
}

/** Decide where a save goes, and hold it when the server is in staging mode. */
export async function stageSave(store: PendingStore, request: SaveRequest): Promise<SaveOutcome> {
    if (await store.getMode(request.serverUrl) === "direct") {
        return { kind: "write-live" };
    }

    const existing = await findRecord(store, request.serverUrl, request.contentUrl);
    const live = await request.readLive(request.contentUrl);
    // A change already waiting keeps its place, unless that place was never
    // known; then the place this save knows, if any, takes over.
    const keepPlace = existing !== null && hasKnownPlace(existing);
    const outcome = buildProposal(existing, {
        serverUrl: request.serverUrl,
        contentUrl: request.contentUrl,
        displayPath: keepPlace ? existing.displayPath : request.displayPath,
        displayPathKnown: keepPlace ? true : request.displayPathKnown !== false,
        proposed: request.content,
        live,
        baseContent: live,
        source: "editor"
    }, request.now());

    if (outcome.kind === "no-change") {
        if (existing) {
            await store.removePending(existing.id);
        }

        return { kind: "matches-live", cleared: existing !== null };
    }

    await store.savePending(outcome.record);

    return { kind: "held", first: outcome.kind === "created", record: outcome.record };
}

/**
 * The held version of a file, when the editor should show it in place of the
 * server's. Null means show what the server has.
 */
export async function stagedContent(store: PendingStore, serverUrl: string, contentUrl: string): Promise<Uint8Array | null> {
    if (await store.getMode(serverUrl) === "direct") {
        return null;
    }

    const record = await findRecord(store, serverUrl, contentUrl);

    return record ? proposedBytes(record) : null;
}
