/**
 * Telling, without reading a file, that it has not changed since Magnus last
 * backed it up.
 *
 * The bulk listing can report each file's sha256 (`?detail=hash`). The
 * manifest records, per path, the sha256 Magnus last backed up there and the
 * Git blob sha it wrote. A file is unchanged on both sides only when all of
 * these agree:
 *
 * - the server reported a hash for it (no hash means "not known", never
 *   "unchanged");
 * - the manifest lists the same path for the same content URL, with that same
 *   sha256;
 * - the repository's blob at that path is still the one Magnus recorded, so
 *   nobody edited the backup by hand since.
 *
 * Anything else is read from the server and planned in full, as before. Pure.
 */

import { IBackupManifest, normalizeSha256 } from "./backupManifest";

export interface IFingerprintCandidate {
    /** Path relative to the backup folder, as `mapBackupPaths` placed it. */
    path: string;
    contentUrl: string;
    /** sha256 the server reported in the listing, if any. */
    serverSha256?: string;
}

/**
 * The Git blob sha the repository already holds for this file, when the file
 * is provably unchanged and need not be read; otherwise null, meaning read it.
 */
export function unchangedBlobSha(
    file: IFingerprintCandidate,
    previous: IBackupManifest,
    repoFiles: ReadonlyMap<string, string>
): string | null {
    const serverSha256 = normalizeSha256(file.serverSha256);

    if (serverSha256 === undefined || !Object.prototype.hasOwnProperty.call(previous.files, file.path)) {
        return null;
    }

    const entry = previous.files[file.path];

    if (entry.contentUrl !== file.contentUrl || entry.sha256 === undefined || entry.blobSha === undefined) {
        return null;
    }
    if (entry.sha256 !== serverSha256) {
        return null;
    }

    return repoFiles.get(file.path) === entry.blobSha ? entry.blobSha : null;
}

/**
 * Whether bytes read from the server match the hash the listing reported.
 * True when there is nothing to compare. A mismatch means the file changed
 * between the listing and the read; the bytes read are what gets backed up.
 */
export function hashAgrees(serverSha256: string | undefined, readSha256: string): boolean {
    const reported = normalizeSha256(serverSha256);

    return reported === undefined || reported === readSha256.toLowerCase();
}
