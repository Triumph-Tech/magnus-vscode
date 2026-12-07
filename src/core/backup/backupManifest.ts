/**
 * The record of what Magnus wrote into a backup folder.
 *
 * It lives in the repository itself, at `<backup folder>/.magnus-backup.json`,
 * so every teammate's Magnus reads the same list. Only files listed here are
 * ever changed or removed by a backup; anything else in the folder belongs to
 * a person and is left alone.
 *
 *   { "version": 1, "server": "https://rock.example.org",
 *     "files": { "Mobile Apps/App/Home.xaml": {
 *         "contentUrl": "...", "sha256": "9f86d0...", "blobSha": "e69de2..." } } }
 *
 * Paths are relative to the backup folder. Keys are written sorted so the file
 * diffs cleanly from one backup to the next.
 *
 * `sha256` and `blobSha` are fingerprints of the content Magnus last wrote or
 * confirmed at that path: its sha256 (the same fingerprint the server reports
 * in a bulk listing) and its Git blob id. Together they let a run see that a
 * file is unchanged on both sides without reading it from the server. Both are
 * optional: manifests written before they existed simply have none, and such
 * a file is read and compared in full, after which both are written.
 */

import { normalizeServer } from "../itemUris";
import { compareText } from "./backupPaths";

export const BACKUP_MANIFEST_VERSION = 1;

export interface IBackupManifestEntry {
    contentUrl: string;
    /** sha256 hex of the content Magnus last backed up at this path. */
    sha256?: string;
    /** Git blob sha of that same content, as it sits in the repository. */
    blobSha?: string;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BLOB_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A lowercase sha256 hex string, or undefined when the value is not one. */
export function normalizeSha256(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }

    const lower = value.trim().toLowerCase();

    return SHA256_PATTERN.test(lower) ? lower : undefined;
}

function normalizeBlobSha(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }

    const lower = value.trim().toLowerCase();

    return BLOB_SHA_PATTERN.test(lower) ? lower : undefined;
}

/** An entry with only the fields that are set, in a stable order. */
export function manifestEntry(contentUrl: string, sha256?: string, blobSha?: string): IBackupManifestEntry {
    // Both or neither: one fingerprint alone cannot prove anything.
    return sha256 !== undefined && blobSha !== undefined ? { contentUrl, sha256, blobSha } : { contentUrl };
}

export interface IBackupManifest {
    version: 1;
    /** The server the backup copies, as `normalizeServer` gives it. */
    server: string;
    /** Path relative to the backup folder, to what Magnus wrote there. */
    files: Record<string, IBackupManifestEntry>;
}

export type BackupManifestParse =
    /**
     * A manifest to work from. `source` says whether it was read, or whether
     * none existed or it could not be understood, in which case it is empty.
     */
    | { kind: "ok"; manifest: IBackupManifest; source: "read" | "missing" | "invalid" }
    /** The folder backs up a different server. The caller should refuse. */
    | { kind: "other-server"; server: string };

/** An empty manifest for a server. */
export function emptyBackupManifest(serverUrl: string): IBackupManifest {
    return { version: 1, server: normalizeServer(serverUrl), files: {} };
}

/** A manifest key must be a plain relative path: no `.`, `..`, empty or `.git` level. */
function isSafeKey(key: string): boolean {
    if (key === "" || key.startsWith("/") || key.endsWith("/") || key.includes("\\")) {
        return false;
    }

    return key.split("/").every(level => level !== "" && level !== "." && level !== ".." && level.toLowerCase() !== ".git");
}

/**
 * Read a manifest's text. `null` or `undefined` means the file does not exist.
 * Damaged entries are dropped; a damaged file reads as empty.
 */
export function parseBackupManifest(text: string | null | undefined, serverUrl: string): BackupManifestParse {
    const empty = emptyBackupManifest(serverUrl);

    if (text === null || text === undefined) {
        return { kind: "ok", manifest: empty, source: "missing" };
    }

    let value: unknown;

    try {
        value = JSON.parse(text);
    }
    catch {
        return { kind: "ok", manifest: empty, source: "invalid" };
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return { kind: "ok", manifest: empty, source: "invalid" };
    }

    const object = value as Record<string, unknown>;

    if (object.version !== BACKUP_MANIFEST_VERSION || typeof object.server !== "string") {
        return { kind: "ok", manifest: empty, source: "invalid" };
    }

    const server = normalizeServer(object.server);

    if (server !== empty.server) {
        return { kind: "other-server", server };
    }

    const files: Record<string, IBackupManifestEntry> = {};
    const rawFiles = object.files;

    if (rawFiles && typeof rawFiles === "object" && !Array.isArray(rawFiles)) {
        for (const [key, entry] of Object.entries(rawFiles as Record<string, unknown>)) {
            const raw = entry && typeof entry === "object" ? entry as Record<string, unknown> : undefined;
            const contentUrl = raw?.contentUrl;

            if (isSafeKey(key) && typeof contentUrl === "string" && contentUrl !== "") {
                files[key] = manifestEntry(contentUrl, normalizeSha256(raw?.sha256), normalizeBlobSha(raw?.blobSha));
            }
        }
    }

    return { kind: "ok", manifest: { version: 1, server, files }, source: "read" };
}

/** The manifest's text: two-space JSON, keys sorted, ending in a newline. */
export function serializeBackupManifest(manifest: IBackupManifest): string {
    const files: Record<string, IBackupManifestEntry> = {};

    for (const key of Object.keys(manifest.files).sort(compareText)) {
        const entry = manifest.files[key];

        files[key] = manifestEntry(entry.contentUrl, entry.sha256, entry.blobSha);
    }

    return `${JSON.stringify({ version: BACKUP_MANIFEST_VERSION, server: normalizeServer(manifest.server), files }, null, 2)}\n`;
}

/** Path to content URL, the shape `mapBackupPaths` takes as `previous`. */
export function manifestOwners(manifest: IBackupManifest): Map<string, string> {
    return new Map(Object.entries(manifest.files).map(([path, entry]) => [path, entry.contentUrl]));
}

