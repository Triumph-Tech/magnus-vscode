/**
 * Content ids for Backup to GitHub.
 *
 * Git names a file's content by the sha1 of a short header plus the bytes.
 * Computing it locally lets the planner compare server content with what the
 * repository already holds without downloading a single file from GitHub.
 */

import { createHash } from "crypto";

/** Git's blob id: sha1 of `blob <byte length>\0` followed by the bytes. */
export function gitBlobSha(content: Uint8Array): string {
    return createHash("sha1")
        .update(`blob ${content.byteLength}\0`)
        .update(content)
        .digest("hex");
}

/**
 * sha256 of the bytes, hex encoded. This is the same fingerprint the push
 * journal records (`fingerprint` in `pendingDecisions.ts`), so attribution can
 * compare backed-up content with what the developer pushed.
 */
export function sha256Hex(content: Uint8Array): string {
    return createHash("sha256").update(content).digest("hex");
}
