import { describe, expect, it } from "vitest";
import { splitAttribution } from "../core/backup/attribution";
import {
    emptyBackupManifest,
    IBackupManifest,
    manifestOwners,
    parseBackupManifest,
    serializeBackupManifest
} from "../core/backup/backupManifest";
import { inScope, planBackup, planHasFileChanges } from "../core/backup/backupPlan";
import type { JournalEntry } from "../core/pendingStore";

const SERVER = "https://rock.example.org";

function manifest(files: Record<string, string>): IBackupManifest {
    return {
        version: 1,
        server: SERVER,
        files: Object.fromEntries(Object.entries(files).map(([path, contentUrl]) => [path, { contentUrl }]))
    };
}

describe("backup manifest", () => {
    it("serialises with sorted keys and a trailing newline", () => {
        const text = serializeBackupManifest(manifest({ "b/2.lava": "u2", "a/1.lava": "u1", "B.lava": "u3" }));

        expect(text).toBe([
            "{",
            "  \"version\": 1,",
            "  \"server\": \"https://rock.example.org\",",
            "  \"files\": {",
            "    \"B.lava\": {",
            "      \"contentUrl\": \"u3\"",
            "    },",
            "    \"a/1.lava\": {",
            "      \"contentUrl\": \"u1\"",
            "    },",
            "    \"b/2.lava\": {",
            "      \"contentUrl\": \"u2\"",
            "    }",
            "  }",
            "}",
            ""
        ].join("\n"));
    });

    it("reads back what it wrote", () => {
        const original = manifest({ "a/1.lava": "u1" });
        const parsed = parseBackupManifest(serializeBackupManifest(original), SERVER);

        expect(parsed).toEqual({ kind: "ok", manifest: original, source: "read" });
    });

    it("treats a missing file as empty", () => {
        expect(parseBackupManifest(null, SERVER)).toEqual({ kind: "ok", manifest: emptyBackupManifest(SERVER), source: "missing" });
    });

    it("treats damaged text or a wrong version as empty", () => {
        for (const text of ["not json", "[]", "{\"version\":2,\"server\":\"https://rock.example.org\",\"files\":{}}", "{\"version\":1}"]) {
            expect(parseBackupManifest(text, SERVER)).toEqual({ kind: "ok", manifest: emptyBackupManifest(SERVER), source: "invalid" });
        }
    });

    it("reports a different server separately", () => {
        const text = serializeBackupManifest({ version: 1, server: "https://other.example.org", files: {} });

        expect(parseBackupManifest(text, SERVER)).toEqual({ kind: "other-server", server: "https://other.example.org" });
    });

    it("matches servers after normalising", () => {
        const text = JSON.stringify({ version: 1, server: "HTTPS://Rock.Example.org/page", files: {} });

        expect(parseBackupManifest(text, "https://rock.example.org/").kind).toBe("ok");
    });

    it("drops unsafe or malformed entries", () => {
        const text = JSON.stringify({
            version: 1,
            server: SERVER,
            files: {
                "good.lava": { contentUrl: "u1" },
                "../escape.lava": { contentUrl: "u2" },
                "/abs.lava": { contentUrl: "u3" },
                "a/.git/x": { contentUrl: "u4" },
                "nourl.lava": {},
                "empty.lava": { contentUrl: "" }
            }
        });
        const parsed = parseBackupManifest(text, SERVER);

        expect(parsed.kind === "ok" && Object.keys(parsed.manifest.files)).toEqual(["good.lava"]);
    });

    it("gives path owners for path mapping", () => {
        expect(manifestOwners(manifest({ "a.lava": "u1" }))).toEqual(new Map([["a.lava", "u1"]]));
    });
});

describe("inScope", () => {
    it("matches whole folders only", () => {
        expect(inScope("Apps/A/x.lava", ["Apps/A"])).toBe(true);
        expect(inScope("Apps/AB/x.lava", ["Apps/A"])).toBe(false);
        expect(inScope("anything", [""])).toBe(true);
        expect(inScope("anything", [])).toBe(false);
    });
});

describe("planBackup", () => {
    const scope = ["App"];

    it("adds everything on a first backup into an empty folder", () => {
        const plan = planBackup({
            serverFiles: [{ path: "App/b.lava", contentUrl: "u2", sha: "s2" }, { path: "App/a.lava", contentUrl: "u1", sha: "s1" }],
            repoFiles: new Map(),
            previous: emptyBackupManifest(SERVER),
            scope
        });

        expect(plan.add.map(w => w.path)).toEqual(["App/a.lava", "App/b.lava"]);
        expect(plan.update).toEqual([]);
        expect(plan.remove).toEqual([]);
        expect(plan.unchanged).toBe(0);
        expect(plan.manifest).toEqual(manifest({ "App/a.lava": "u1", "App/b.lava": "u2" }));
        expect(planHasFileChanges(plan)).toBe(true);
    });

    it("leaves identical files alone", () => {
        const plan = planBackup({
            serverFiles: [{ path: "App/a.lava", contentUrl: "u1", sha: "s1" }],
            repoFiles: new Map([["App/a.lava", "s1"]]),
            previous: manifest({ "App/a.lava": "u1" }),
            scope
        });

        expect(plan.unchanged).toBe(1);
        expect(planHasFileChanges(plan)).toBe(false);
        expect(plan.manifest).toEqual(manifest({ "App/a.lava": "u1" }));
    });

    it("updates a listed file whose content changed", () => {
        const plan = planBackup({
            serverFiles: [{ path: "App/a.lava", contentUrl: "u1", sha: "new" }],
            repoFiles: new Map([["App/a.lava", "old"]]),
            previous: manifest({ "App/a.lava": "u1" }),
            scope
        });

        expect(plan.update).toEqual([{ path: "App/a.lava", contentUrl: "u1", sha: "new" }]);
    });

    it("re-adds a listed file someone deleted from the repository", () => {
        const plan = planBackup({
            serverFiles: [{ path: "App/a.lava", contentUrl: "u1", sha: "s1" }],
            repoFiles: new Map(),
            previous: manifest({ "App/a.lava": "u1" }),
            scope
        });

        expect(plan.add.map(w => w.path)).toEqual(["App/a.lava"]);
    });

    it("removes a listed file gone from the server inside the scope", () => {
        const plan = planBackup({
            serverFiles: [],
            repoFiles: new Map([["App/gone.lava", "s1"]]),
            previous: manifest({ "App/gone.lava": "u1" }),
            scope
        });

        expect(plan.remove).toEqual([{ path: "App/gone.lava", contentUrl: "u1" }]);
        expect(plan.manifest.files).toEqual({});
    });

    it("keeps a listed file outside the scope even when the run did not see it", () => {
        const plan = planBackup({
            serverFiles: [],
            repoFiles: new Map([["Other/x.lava", "s1"]]),
            previous: manifest({ "Other/x.lava": "u1" }),
            scope
        });

        expect(plan.remove).toEqual([]);
        expect(plan.manifest).toEqual(manifest({ "Other/x.lava": "u1" }));
    });

    it("never removes a file the manifest does not list", () => {
        const plan = planBackup({
            serverFiles: [],
            repoFiles: new Map([["App/README.md", "s1"]]),
            previous: emptyBackupManifest(SERVER),
            scope
        });

        expect(plan.remove).toEqual([]);
        expect(plan.manifest.files).toEqual({});
    });

    it("drops a listed file already gone from both sides without removing it", () => {
        const plan = planBackup({
            serverFiles: [],
            repoFiles: new Map(),
            previous: manifest({ "App/gone.lava": "u1" }),
            scope
        });

        expect(plan.remove).toEqual([]);
        expect(plan.dropped).toEqual(["App/gone.lava"]);
        expect(plan.manifest.files).toEqual({});
    });

    it("reports a hand-written file with different content as a conflict and does not list it", () => {
        const plan = planBackup({
            serverFiles: [{ path: "App/a.lava", contentUrl: "u1", sha: "server" }],
            repoFiles: new Map([["App/a.lava", "mine"]]),
            previous: emptyBackupManifest(SERVER),
            scope
        });

        expect(plan.update).toEqual([]);
        expect(plan.conflicts).toEqual([{ path: "App/a.lava", contentUrl: "u1", serverSha: "server", repoSha: "mine" }]);
        expect(plan.manifest.files).toEqual({});
    });

    it("adopts a hand-written file that already matches", () => {
        const plan = planBackup({
            serverFiles: [{ path: "App/a.lava", contentUrl: "u1", sha: "same" }],
            repoFiles: new Map([["App/a.lava", "same"]]),
            previous: emptyBackupManifest(SERVER),
            scope
        });

        expect(plan.adopted).toEqual(["App/a.lava"]);
        expect(plan.unchanged).toBe(1);
        expect(plan.manifest).toEqual(manifest({ "App/a.lava": "u1" }));
    });

    it("treats an item renamed on the server as an add and a removal", () => {
        const plan = planBackup({
            serverFiles: [{ path: "App/new.lava", contentUrl: "u1", sha: "s1" }],
            repoFiles: new Map([["App/old.lava", "s1"]]),
            previous: manifest({ "App/old.lava": "u1" }),
            scope
        });

        expect(plan.add.map(w => w.path)).toEqual(["App/new.lava"]);
        expect(plan.remove.map(r => r.path)).toEqual(["App/old.lava"]);
    });

    it("ignores a server file claiming the manifest's own path", () => {
        const plan = planBackup({
            serverFiles: [{ path: ".magnus-backup.json", contentUrl: "u1", sha: "s1" }],
            repoFiles: new Map(),
            previous: emptyBackupManifest(SERVER),
            scope: [""]
        });

        expect(plan.add).toEqual([]);
    });
});

describe("splitAttribution", () => {
    const entry = (contentUrl: string, fingerprint: string, at: string, note?: string): JournalEntry =>
        ({ at, contentUrl, displayPath: "/x", fingerprint, via: "push", note });
    const change = (path: string, contentUrl: string, sha256: string): { path: string; contentUrl: string; sha256: string } => ({ path, contentUrl, sha256 });

    it("gives the developer a change matching their newest push", () => {
        const pushed = entry("https://rock/a", "f1", "2026-12-04T10:00:00Z", "Fix header");
        const split = splitAttribution([change("a.lava", "https://rock/a", "f1")], [pushed]);

        expect(split.developer).toEqual([{ change: change("a.lava", "https://rock/a", "f1"), entry: pushed }]);
        expect(split.magnus).toEqual([]);
        expect(split.consumed).toEqual([pushed]);
    });

    it("gives Magnus a change when the newest push holds different content", () => {
        const journal = [
            entry("https://rock/a", "f1", "2026-12-04T10:00:00Z"),
            entry("https://rock/a", "f2", "2026-12-04T11:00:00Z")
        ];
        const split = splitAttribution([change("a.lava", "https://rock/a", "f1")], journal);

        expect(split.developer).toEqual([]);
        expect(split.magnus).toHaveLength(1);
        expect(split.consumed).toEqual([]);
    });

    it("uses the newest entry even when the journal is out of order", () => {
        const newest = entry("https://rock/a", "f2", "2026-12-04T11:00:00Z");
        const split = splitAttribution([change("a.lava", "https://rock/a", "f2")], [newest, entry("https://rock/a", "f1", "2026-12-04T10:00:00Z")]);

        expect(split.consumed).toEqual([newest]);
    });

    it("gives Magnus a change nobody on this computer pushed", () => {
        const split = splitAttribution([change("b.lava", "https://rock/b", "f9")], [entry("https://rock/a", "f9", "2026-12-04T10:00:00Z")]);

        expect(split.magnus.map(c => c.path)).toEqual(["b.lava"]);
    });

    it("matches content URLs across http and https", () => {
        const split = splitAttribution([change("a.lava", "https://rock/a", "f1")], [entry("http://rock/a", "f1", "2026-12-04T10:00:00Z")]);

        expect(split.developer).toHaveLength(1);
    });
});
