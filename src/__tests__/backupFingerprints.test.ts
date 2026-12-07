import { describe, expect, it } from "vitest";
import { hashAgrees, unchangedBlobSha } from "../core/backup/backupFingerprints";
import { emptyBackupManifest, IBackupManifest, parseBackupManifest, serializeBackupManifest } from "../core/backup/backupManifest";
import { planBackup } from "../core/backup/backupPlan";

const SERVER = "https://rock.example.org";
const PATH = "Mobile Apps/App/Home.xaml";
const URL = `${SERVER}/api/TriumphTech/Magnus/FileContent/page-metadata/10/home.xaml`;
const SHA256 = "a".repeat(64);
const BLOB = "b".repeat(40);

function manifest(entry: Record<string, string>): IBackupManifest {
    return { version: 1, server: SERVER, files: { [PATH]: { contentUrl: URL, ...entry } } };
}

describe("manifest fingerprints", () => {
    it("reads and writes both fingerprints, lowercased, in a stable order", () => {
        const text = JSON.stringify({ version: 1, server: SERVER, files: { [PATH]: { blobSha: BLOB.toUpperCase(), sha256: SHA256.toUpperCase(), contentUrl: URL } } });
        const parsed = parseBackupManifest(text, SERVER);

        expect(parsed.kind === "ok" && parsed.manifest.files[PATH]).toEqual({ contentUrl: URL, sha256: SHA256, blobSha: BLOB });
        expect(parsed.kind === "ok" && serializeBackupManifest(parsed.manifest)).toBe(
            `{\n  "version": 1,\n  "server": "${SERVER}",\n  "files": {\n    "${PATH}": {\n      "contentUrl": "${URL}",\n      "sha256": "${SHA256}",\n      "blobSha": "${BLOB}"\n    }\n  }\n}\n`
        );
    });

    it("keeps reading a manifest from the previous version, which has none", () => {
        const parsed = parseBackupManifest(JSON.stringify({ version: 1, server: SERVER, files: { [PATH]: { contentUrl: URL } } }), SERVER);

        expect(parsed.kind === "ok" && parsed.manifest.files[PATH]).toEqual({ contentUrl: URL });
    });

    it("drops a damaged fingerprint, and one without its partner, but keeps the file", () => {
        const damaged = parseBackupManifest(JSON.stringify({ version: 1, server: SERVER, files: { [PATH]: { contentUrl: URL, sha256: "nope", blobSha: BLOB } } }), SERVER);
        const alone = parseBackupManifest(JSON.stringify({ version: 1, server: SERVER, files: { [PATH]: { contentUrl: URL, sha256: SHA256 } } }), SERVER);

        expect(damaged.kind === "ok" && damaged.manifest.files[PATH]).toEqual({ contentUrl: URL });
        expect(alone.kind === "ok" && alone.manifest.files[PATH]).toEqual({ contentUrl: URL });
    });
});

describe("unchangedBlobSha", () => {
    const repo = new Map([[PATH, BLOB]]);
    const candidate = { path: PATH, contentUrl: URL, serverSha256: SHA256 };

    it("skips reading when the server hash, the manifest and the repository blob all agree", () => {
        expect(unchangedBlobSha(candidate, manifest({ sha256: SHA256, blobSha: BLOB }), repo)).toBe(BLOB);
        expect(unchangedBlobSha({ ...candidate, serverSha256: SHA256.toUpperCase() }, manifest({ sha256: SHA256, blobSha: BLOB }), repo)).toBe(BLOB);
    });

    it("reads a file the server gave no usable hash for", () => {
        expect(unchangedBlobSha({ path: PATH, contentUrl: URL }, manifest({ sha256: SHA256, blobSha: BLOB }), repo)).toBeNull();
        expect(unchangedBlobSha({ ...candidate, serverSha256: "abc" }, manifest({ sha256: SHA256, blobSha: BLOB }), repo)).toBeNull();
    });

    it("reads a file whose hash changed on the server", () => {
        expect(unchangedBlobSha({ ...candidate, serverSha256: "c".repeat(64) }, manifest({ sha256: SHA256, blobSha: BLOB }), repo)).toBeNull();
    });

    it("reads a path the manifest does not list, or lists for another content URL, or lists without fingerprints", () => {
        expect(unchangedBlobSha(candidate, emptyBackupManifest(SERVER), repo)).toBeNull();
        expect(unchangedBlobSha({ ...candidate, contentUrl: `${URL}?other` }, manifest({ sha256: SHA256, blobSha: BLOB }), repo)).toBeNull();
        expect(unchangedBlobSha(candidate, manifest({}), repo)).toBeNull();
    });

    it("reads a file edited by hand in the repository, or gone from it", () => {
        expect(unchangedBlobSha(candidate, manifest({ sha256: SHA256, blobSha: BLOB }), new Map([[PATH, "d".repeat(40)]]))).toBeNull();
        expect(unchangedBlobSha(candidate, manifest({ sha256: SHA256, blobSha: BLOB }), new Map())).toBeNull();
    });
});

describe("hashAgrees", () => {
    it("compares the bytes read with the listed hash, and agrees when there was none", () => {
        expect(hashAgrees(SHA256, SHA256)).toBe(true);
        expect(hashAgrees(SHA256.toUpperCase(), SHA256)).toBe(true);
        expect(hashAgrees(SHA256, "c".repeat(64))).toBe(false);
        expect(hashAgrees(undefined, SHA256)).toBe(true);
    });
});

describe("planBackup and fingerprints", () => {
    it("records the fingerprints of what it plans, and carries entries outside the scope whole", () => {
        const outside = { contentUrl: `${SERVER}/other`, sha256: "e".repeat(64), blobSha: "f".repeat(40) };
        const previous: IBackupManifest = { version: 1, server: SERVER, files: { "Other/x.lava": outside } };
        const plan = planBackup({
            serverFiles: [{ path: PATH, contentUrl: URL, sha: BLOB, sha256: SHA256 }, { path: "Mobile Apps/App/b.lava", contentUrl: `${URL}b`, sha: "1".repeat(40) }],
            repoFiles: new Map([["Other/x.lava", "f".repeat(40)]]),
            previous,
            scope: ["Mobile Apps/App"]
        });

        expect(plan.manifest.files[PATH]).toEqual({ contentUrl: URL, sha256: SHA256, blobSha: BLOB });
        expect(plan.manifest.files["Mobile Apps/App/b.lava"]).toEqual({ contentUrl: `${URL}b` });
        expect(plan.manifest.files["Other/x.lava"]).toEqual(outside);
        expect(plan.add.find(w => w.path === PATH)?.sha256).toBe(SHA256);
    });
});
