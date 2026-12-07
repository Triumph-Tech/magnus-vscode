/**
 * The rules for pending changes, as pure functions.
 *
 * A pending change is new content for one server file that waits on this
 * computer until a person pushes it. Nothing here touches disk or network, so
 * every rule can be tested without a server.
 */

import { createHash } from "crypto";
import { normalizeServer } from "./itemUris";

export const PENDING_RECORD_VERSION = 1;

export type PendingSource = "cli" | "editor";

export type PendingRecord = {
    version: number;
    id: string;
    /** `scheme://authority` of the server this change belongs to. */
    serverUrl: string;
    /** The web URL that reads and writes the file, from the server's descriptor. */
    contentUrl: string;
    /** Readable location, such as app, page and block names. */
    displayPath: string;
    /**
     * False when `displayPath` is not a place in the Servers list but only the
     * file name, because the place was not known when the change was saved.
     * Absent means known, which is what the CLI and older records give.
     */
    displayPathKnown?: boolean;
    /** The full proposed content, base64. */
    contentBase64: string;
    /** sha256 of the live content when the change was first proposed. */
    baseFingerprint: string;
    /**
     * The live content itself when the change was first proposed, base64.
     * Optional: records written before it existed, or by a caller that did
     * not supply it, have none. When present it always matches
     * `baseFingerprint`.
     */
    baseContentBase64?: string;
    createdAt: string;
    updatedAt: string;
    note?: string;
    source: PendingSource;
};

export type ProposalInput = {
    serverUrl: string;
    contentUrl: string;
    displayPath: string;
    /** False when `displayPath` is only the file name. Absent means known. */
    displayPathKnown?: boolean;
    proposed: Uint8Array;
    /** The live content read while proposing. */
    live: Uint8Array;
    /**
     * Pass the same bytes as `live` to keep a copy of what the change started
     * from, so a person can later see what changed on the server. Optional, so
     * callers that leave it out still work.
     */
    baseContent?: Uint8Array;
    note?: string;
    source: PendingSource;
};

/** Lowercase hex sha256, the same fingerprint the server reports. */
export function fingerprint(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** One id per file per server, so a second proposal lands on the first. */
export function pendingId(serverUrl: string, contentUrl: string): string {
    return createHash("sha256")
        .update(`${normalizeServer(serverUrl)}\n${contentUrl}`)
        .digest("hex")
        .substring(0, 16);
}

export type ProposalOutcome =
    /** Nothing to hold: the proposal is what the server already has. */
    | { kind: "no-change" }
    | { kind: "created" | "replaced"; record: PendingRecord };

/**
 * Turn a proposal into the record to store.
 *
 * Proposing again for the same file replaces the content and keeps the first
 * base fingerprint. The base records what the proposer's work started from; if
 * it moved to "live right now" on every proposal, a change someone else made in
 * between would stop being detected at push.
 */
export function buildProposal(existing: PendingRecord | null, input: ProposalInput, now: Date): ProposalOutcome {
    if (fingerprint(input.proposed) === fingerprint(input.live)) {
        return { kind: "no-change" };
    }

    const stamp = now.toISOString();
    const note = input.note?.trim();
    const baseFingerprint = existing ? existing.baseFingerprint : fingerprint(input.live);
    const baseContentBase64 = existing?.baseContentBase64 ?? suppliedBase(input, baseFingerprint);

    return {
        kind: existing ? "replaced" : "created",
        record: {
            version: PENDING_RECORD_VERSION,
            id: pendingId(input.serverUrl, input.contentUrl),
            serverUrl: normalizeServer(input.serverUrl),
            contentUrl: input.contentUrl,
            displayPath: input.displayPath,
            ...(input.displayPathKnown === false ? { displayPathKnown: false } : {}),
            contentBase64: Buffer.from(input.proposed).toString("base64"),
            baseFingerprint,
            ...(baseContentBase64 !== undefined ? { baseContentBase64 } : {}),
            createdAt: existing ? existing.createdAt : stamp,
            updatedAt: stamp,
            note: note ? note : existing?.note,
            source: input.source
        }
    };
}

/**
 * The base content to store, from what the caller supplied. It is kept only
 * when it is exactly what the base fingerprint describes: on a re-proposal the
 * caller's copy is today's live content, which may no longer be the base.
 */
function suppliedBase(input: ProposalInput, baseFingerprint: string): string | undefined {
    if (!input.baseContent || fingerprint(input.baseContent) !== baseFingerprint) {
        return undefined;
    }

    return Buffer.from(input.baseContent).toString("base64");
}

export type PushDecision =
    /** The server still holds what the proposal started from. Safe to write. */
    | "clean"
    /** The server already holds the proposed content. Nothing to write. */
    | "already-applied"
    /** Someone changed the file since it was proposed. Needs a person. */
    | "stale";

/** Decide what Push may do, from three fingerprints. */
export function classifyPush(baseFingerprint: string, liveFingerprint: string, proposedFingerprint: string): PushDecision {
    if (liveFingerprint === proposedFingerprint) {
        return "already-applied";
    }

    return liveFingerprint === baseFingerprint ? "clean" : "stale";
}

/** The proposed bytes of a record. */
export function proposedBytes(record: PendingRecord): Uint8Array {
    return new Uint8Array(Buffer.from(record.contentBase64, "base64"));
}

/** The content a record started from, or null when the record has none. */
export function baseBytes(record: PendingRecord): Uint8Array | null {
    return typeof record.baseContentBase64 === "string"
        ? new Uint8Array(Buffer.from(record.baseContentBase64, "base64"))
        : null;
}

/** Parse a stored record, or null when the file is not one we can use. */
export function parsePendingRecord(json: string): PendingRecord | null {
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
    const strings = ["id", "serverUrl", "contentUrl", "displayPath", "contentBase64", "baseFingerprint", "createdAt", "updatedAt"];

    if (record.version !== PENDING_RECORD_VERSION || strings.some(key => typeof record[key] !== "string")) {
        return null;
    }
    if (record.source !== "cli" && record.source !== "editor") {
        return null;
    }
    // The base copy is a convenience. One that is not a string is dropped,
    // not a reason to lose the pending change.
    if (record.baseContentBase64 !== undefined && typeof record.baseContentBase64 !== "string") {
        delete record.baseContentBase64;
    }
    if (record.displayPathKnown !== undefined && typeof record.displayPathKnown !== "boolean") {
        delete record.displayPathKnown;
    }
    if (record.id !== pendingId(record.serverUrl as string, record.contentUrl as string)) {
        return null;
    }
    // A record can only ever be pushed to the server it names.
    if (!(record.contentUrl as string).toLowerCase().startsWith(`${normalizeServer(record.serverUrl as string)}/`)) {
        return null;
    }

    return value as PendingRecord;
}

export type ServerMode = "propose" | "direct";

/** Every server is in propose mode unless a person chose direct. */
export function modeFor(modes: Record<string, unknown>, serverUrl: string): ServerMode {
    return modes[normalizeServer(serverUrl)] === "direct" ? "direct" : "propose";
}
