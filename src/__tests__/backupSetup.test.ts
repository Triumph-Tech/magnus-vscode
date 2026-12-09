import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    findRoot,
    findSetup,
    folderTakenBy,
    IBackupServerSetup,
    parseBackupSetups,
    parseRepositoryInput,
    quietPeriodMs,
    longestWaitMs,
    pushWaitMs,
    serializeBackupSetups,
    suggestBaseFolder,
    suggestBaseFolderFor,
    TWO_PART_ENDINGS,
    withBackedUp,
    withoutRoot,
    withRoot,
    withSetup,
    withTarget
} from "../core/backup/backupSetup";
import { BackupQueue, queueKey } from "../core/backup/backupQueue";
import { JournalEntry, journalWithout, PendingStore, serverFileKey } from "../core/pendingStore";

const APP = ["Mobile Apps", "Main App"];
const APP_URI = "/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/3";

function setup(overrides: Partial<IBackupServerSetup> = {}): IBackupServerSetup {
    return {
        serverUrl: "https://rock.example.org",
        owner: "example",
        repo: "rock-backup",
        branch: "main",
        baseFolder: "example.org",
        roots: [{ displaySegments: APP, uri: APP_URI, backedUpAt: null }],
        ...overrides
    };
}

describe("backup setup file", () => {
    it("reads back what it writes", () => {
        const setups = [setup(), setup({ serverUrl: "https://admin.other.org", roots: [] })];

        expect(parseBackupSetups(serializeBackupSetups(setups))).toEqual([setups[1], setups[0]]);
    });

    it("writes servers in a stable order whatever order they were added in", () => {
        const a = setup({ serverUrl: "https://b.org" });
        const b = setup({ serverUrl: "https://a.org" });

        expect(serializeBackupSetups([a, b])).toBe(serializeBackupSetups([b, a]));
    });

    it("never writes a token or anything beyond the setup", () => {
        const text = serializeBackupSetups([setup()]);

        expect(Object.keys(JSON.parse(text).servers[0]).sort()).toEqual(["baseFolder", "branch", "owner", "repo", "roots", "serverUrl"]);
    });

    it("gives no setup for a missing, empty or damaged file", () => {
        expect(parseBackupSetups(null)).toEqual([]);
        expect(parseBackupSetups("")).toEqual([]);
        expect(parseBackupSetups("{ not json")).toEqual([]);
        expect(parseBackupSetups("[1, 2]")).toEqual([]);
    });

    it("skips damaged entries and keeps the good ones", () => {
        const text = JSON.stringify({
            version: 1,
            servers: [
                { serverUrl: "https://a.org", owner: "o", repo: "r" },
                { serverUrl: "https://b.org", owner: "o", repo: "r", branch: "main", baseFolder: "../up" },
                { serverUrl: "https://c.org", owner: "o", repo: "r", branch: "main", baseFolder: "c", roots: [{ displaySegments: [] }, { displaySegments: ["A"], uri: 5 }, "x"] }
            ]
        });

        expect(parseBackupSetups(text)).toEqual([
            { serverUrl: "https://c.org", owner: "o", repo: "r", branch: "main", baseFolder: "c", roots: [{ displaySegments: ["A"], uri: null, backedUpAt: null }] }
        ]);
    });

    it("keeps the first entry when a server appears twice, however it is spelled", () => {
        const text = JSON.stringify({ servers: [setup(), setup({ serverUrl: "HTTPS://ROCK.example.org/", repo: "second" })] });

        expect(parseBackupSetups(text).map(s => s.repo)).toEqual(["rock-backup"]);
    });

    it("normalises the folder it reads", () => {
        const text = JSON.stringify({ servers: [setup({ baseFolder: "\\backups//rock/" })] });

        expect(parseBackupSetups(text)[0].baseFolder).toBe("backups/rock");
    });

    it("drops a repeated root", () => {
        const text = JSON.stringify({ servers: [setup({ roots: [{ displaySegments: APP, uri: null, backedUpAt: null }, { displaySegments: APP, uri: "x", backedUpAt: null }] })] });

        expect(parseBackupSetups(text)[0].roots).toHaveLength(1);
    });
});

describe("finding and changing roots", () => {
    it("finds a server however its address is spelled", () => {
        expect(findSetup([setup()], "https://ROCK.example.org/page")).toBeDefined();
        expect(findSetup([setup()], "http://rock.example.org")).toBeUndefined();
    });

    it("finds a root by its display names, or by its URI after a rename", () => {
        const s = setup();

        expect(findRoot(s, APP, null)).toBe(s.roots[0]);
        expect(findRoot(s, ["Mobile Apps", "Renamed"], APP_URI)).toBe(s.roots[0]);
        expect(findRoot(s, ["Mobile Apps", "Other"], "/other")).toBeUndefined();
        expect(findRoot(undefined, APP, APP_URI)).toBeUndefined();
    });

    it("keeps names with slashes apart from deeper paths", () => {
        const s = setup({ roots: [{ displaySegments: ["Mobile Apps", "Sandbox / Jay"], uri: null, backedUpAt: null }] });

        expect(findRoot(s, ["Mobile Apps", "Sandbox ", " Jay"], null)).toBeUndefined();
        expect(findRoot(s, ["Mobile Apps", "Sandbox / Jay"], null)).toBeDefined();
    });

    it("adds a root once, refreshing its URI when added again", () => {
        const s = withRoot(setup({ roots: [] }), APP, null);

        expect(s.roots).toEqual([{ displaySegments: APP, uri: null, backedUpAt: null }]);
        expect(withRoot(s, APP, APP_URI).roots).toEqual([{ displaySegments: APP, uri: APP_URI, backedUpAt: null }]);
    });

    it("removes a root and nothing else", () => {
        const s = withRoot(setup(), ["Themes", "Rock"], null);

        expect(withoutRoot(s, APP).roots.map(r => r.displaySegments)).toEqual([["Themes", "Rock"]]);
        expect(withoutRoot(s, APP).owner).toBe("example");
    });

    it("records a run, taking a new name when the item was renamed", () => {
        const s = withBackedUp(setup(), [{ previous: APP, current: ["Mobile Apps", "Main App 2"], uri: APP_URI }], "2026-12-04T10:00:00.000Z");

        expect(s.roots).toEqual([{ displaySegments: ["Mobile Apps", "Main App 2"], uri: APP_URI, backedUpAt: "2026-12-04T10:00:00.000Z" }]);
    });

    it("replaces one server's setup and keeps the others", () => {
        const other = setup({ serverUrl: "https://other.org" });
        const next = withSetup([setup(), other], setup({ repo: "changed" }));

        expect(next.map(s => s.repo).sort()).toEqual(["changed", "rock-backup"]);
    });

    it("treats every root as never backed up after the destination changes", () => {
        const done = withBackedUp(setup(), [{ previous: APP, current: APP, uri: APP_URI }], "2026-12-04T10:00:00.000Z");
        const moved = withTarget(done, { owner: "new", repo: "place", branch: "backups", baseFolder: "/a/b/" });

        expect(moved).toMatchObject({ owner: "new", repo: "place", branch: "backups", baseFolder: "a/b" });
        expect(moved.roots[0].backedUpAt).toBeNull();
    });
});

describe("suggestBaseFolder", () => {
    it("drops any subdomain and keeps the main domain", () => {
        expect(suggestBaseFolder("https://rock.gracechurch.org")).toBe("gracechurch.org");
        expect(suggestBaseFolder("https://admin.gracechurch.org")).toBe("gracechurch.org");
        expect(suggestBaseFolder("https://STAFF.gracechurch.org/page/1")).toBe("gracechurch.org");
        expect(suggestBaseFolder("https://www.gracechurch.org")).toBe("gracechurch.org");
        expect(suggestBaseFolder("https://my.example.org")).toBe("example.org");
        expect(suggestBaseFolder("https://portal.gracechurch.org")).toBe("gracechurch.org");
        expect(suggestBaseFolder("https://rock.sandbox.gracechurch.org")).toBe("gracechurch.org");
    });

    it("keeps three labels under a two part ending", () => {
        expect(suggestBaseFolder("https://rock.church.co.uk")).toBe("church.co.uk");
        expect(suggestBaseFolder("https://church.co.uk")).toBe("church.co.uk");
        expect(suggestBaseFolder("https://my.church.org.au")).toBe("church.org.au");
        expect(suggestBaseFolder("https://a.b.church.com.br")).toBe("church.com.br");
        expect(TWO_PART_ENDINGS).toContain("co.nz");
        expect(TWO_PART_ENDINGS).toContain("co.za");
    });

    it("keeps a host with nothing to drop as it is", () => {
        expect(suggestBaseFolder("https://rock.org")).toBe("rock.org");
        expect(suggestBaseFolder("https://rock.local")).toBe("rock.local");
        expect(suggestBaseFolder("http://rockserver")).toBe("rockserver");
        expect(suggestBaseFolder("http://192.168.1.20")).toBe("192.168.1.20");
    });

    it("keeps the port, as a name that is safe on every system", () => {
        expect(suggestBaseFolder("http://localhost:6229")).toBe("localhost-6229");
        expect(suggestBaseFolder("https://rock.example.org:8443")).toBe("example.org-8443");
        expect(suggestBaseFolder("http://10.0.0.5:8080")).toBe("10.0.0.5-8080");
    });
});

describe("suggestBaseFolderFor", () => {
    const where = { owner: "example", repo: "rock-backup", branch: "main" };
    const live = setup({ serverUrl: "https://rock.example.org", baseFolder: "example.org" });

    it("suggests the main domain when nobody else uses it", () => {
        expect(suggestBaseFolderFor("https://sandbox.example.org", where, [])).toBe("example.org");
        expect(suggestBaseFolderFor("https://sandbox.example.org", { ...where, branch: "other" }, [live])).toBe("example.org");
        expect(suggestBaseFolderFor("https://sandbox.example.org", { ...where, repo: "elsewhere" }, [live])).toBe("example.org");
    });

    it("puts the dropped subdomain after the domain when another server has the folder", () => {
        expect(suggestBaseFolderFor("https://sandbox.example.org", where, [live])).toBe("example.org-sandbox");
        expect(suggestBaseFolderFor("https://rock.sandbox.example.org", where, [live])).toBe("example.org-rock-sandbox");
        expect(suggestBaseFolderFor("https://sandbox.example.org", { ...where, owner: "EXAMPLE" }, [live])).toBe("example.org-sandbox");
    });

    it("does not count the same server as another one", () => {
        expect(suggestBaseFolderFor("https://ROCK.example.org/", where, [live])).toBe("example.org");
    });

    it("adds a number when there is no subdomain or that folder is taken too", () => {
        const bare = setup({ serverUrl: "https://example.org", baseFolder: "example.org" });

        expect(suggestBaseFolderFor("https://www2.example.org", where, [setup({ serverUrl: "https://x.example.org", baseFolder: "example.org-www2" }), bare])).toBe("example.org-www2-2");
        expect(suggestBaseFolderFor("https://example.org", where, [live])).toBe("example.org-2");
    });
});

describe("folderTakenBy", () => {
    const live = setup({ serverUrl: "https://rock.example.org", baseFolder: "example.org" });
    const target = { owner: "example", repo: "rock-backup", branch: "main", baseFolder: "example.org" };

    it("names the other server backing up into the same folder of the same repository and branch", () => {
        expect(folderTakenBy([live], "https://sandbox.example.org", target)).toBe(live);
        expect(folderTakenBy([live], "https://sandbox.example.org", { ...target, baseFolder: "/Example.org/" })).toBe(live);
        expect(folderTakenBy([live], "https://sandbox.example.org", { ...target, repo: "Rock-Backup" })).toBe(live);
    });

    it("allows a different folder, branch or repository, and the same server", () => {
        expect(folderTakenBy([live], "https://sandbox.example.org", { ...target, baseFolder: "example.org-sandbox" })).toBeUndefined();
        expect(folderTakenBy([live], "https://sandbox.example.org", { ...target, branch: "sandbox" })).toBeUndefined();
        expect(folderTakenBy([live], "https://sandbox.example.org", { ...target, repo: "other" })).toBeUndefined();
        expect(folderTakenBy([live], "https://rock.example.org", target)).toBeUndefined();
    });

    it("treats the top of the repository as a folder like any other", () => {
        const top = setup({ serverUrl: "https://a.org", baseFolder: "" });

        expect(folderTakenBy([top], "https://b.org", { ...target, baseFolder: "" })).toBe(top);
    });
});

describe("parseRepositoryInput", () => {
    it("reads owner/name in its common spellings", () => {
        expect(parseRepositoryInput(" my-church/rock-backup ")).toEqual({ owner: "my-church", repo: "rock-backup" });
        expect(parseRepositoryInput("https://github.com/my-church/rock-backup.git")).toEqual({ owner: "my-church", repo: "rock-backup" });
        expect(parseRepositoryInput("git@github.com:my-church/rock.backup")).toEqual({ owner: "my-church", repo: "rock.backup" });
    });

    it("refuses anything else", () => {
        expect(parseRepositoryInput("rock-backup")).toBeNull();
        expect(parseRepositoryInput("a/b/c")).toBeNull();
        expect(parseRepositoryInput("-bad/repo")).toBeNull();
        expect(parseRepositoryInput("owner/..")).toBeNull();
        expect(parseRepositoryInput("")).toBeNull();
    });
});

describe("pushWaitMs", () => {
    const quiet = 60 * 60000;
    const longest = 240 * 60000;

    it("waits the quiet period after a push", () => {
        expect(pushWaitMs(1000, 1000, quiet, longest)).toBe(quiet);
    });

    it("never waits past the longest wait after the first push of the run", () => {
        expect(pushWaitMs(0, 210 * 60000, quiet, longest)).toBe(30 * 60000);
        expect(pushWaitMs(0, 300 * 60000, quiet, longest)).toBe(0);
    });

    it("reads the longest wait from the setting, four hours by default", () => {
        expect(longestWaitMs(undefined)).toBe(240 * 60000);
        expect(longestWaitMs(90)).toBe(90 * 60000);
    });
});

describe("quietPeriodMs", () => {
    it("defaults to an hour and never goes under one", () => {
        expect(quietPeriodMs(undefined)).toBe(60 * 60000);
        expect(quietPeriodMs("10")).toBe(60 * 60000);
        expect(quietPeriodMs(10)).toBe(10 * 60000);
        expect(quietPeriodMs(0)).toBe(60000);
        expect(quietPeriodMs(-3)).toBe(60000);
        expect(quietPeriodMs(Number.NaN)).toBe(60 * 60000);
    });
});

describe("BackupQueue", () => {
    it("runs tasks for one repository and branch one after the other, even after a failure", async () => {
        const queue = new BackupQueue();
        const key = queueKey({ owner: "O", repo: "R", branch: "main" });
        const order: string[] = [];
        let release!: () => void;
        const first = queue.run(key, () => new Promise<void>(resolve => {
            order.push("first started");
            release = resolve;
        }));
        const failing = queue.run(key, async () => {
            order.push("second started");
            throw new Error("no");
        });
        const third = queue.run(key, async () => {
            order.push("third started");
        });

        expect(queue.isBusy(key)).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(order).toEqual(["first started"]);
        release();
        await first;
        await expect(failing).rejects.toThrow("no");
        await third;
        expect(order).toEqual(["first started", "second started", "third started"]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(queue.isBusy(key)).toBe(false);
    });

    it("keys on repository letters without case but on the branch exactly", () => {
        expect(queueKey({ owner: "O", repo: "R", branch: "main" })).toBe(queueKey({ owner: "o", repo: "r", branch: "main" }));
        expect(queueKey({ owner: "o", repo: "r", branch: "Main" })).not.toBe(queueKey({ owner: "o", repo: "r", branch: "main" }));
    });
});

describe("journal rewrite", () => {
    const entry = (at: string, contentUrl: string, fingerprint: string): JournalEntry => ({ at, contentUrl, displayPath: "/x", fingerprint, via: "push" });
    const a = entry("2026-01-01T00:00:00Z", "https://s/a", "1");
    const b = entry("2026-01-02T00:00:00Z", "https://s/b", "2");

    it("takes out exactly the consumed entries", () => {
        expect(journalWithout([a, b], [{ ...a }])).toEqual([b]);
    });

    it("takes out one copy per consumed entry", () => {
        expect(journalWithout([a, a, b], [a])).toEqual([a, b]);
    });

    it("ignores the note when matching, and keeps entries that differ in any recorded field", () => {
        expect(journalWithout([{ ...a, note: "x" }], [a])).toEqual([]);
        expect(journalWithout([a], [{ ...a, fingerprint: "other" }])).toEqual([a]);
    });

    describe("on disk", () => {
        let root: string;

        beforeEach(async () => {
            root = await mkdtemp(join(tmpdir(), "magnus-backup-"));
        });

        afterEach(async () => {
            await rm(root, { recursive: true, force: true });
        });

        it("rewrites the journal without the consumed entries and keeps the rest", async () => {
            const store = new PendingStore(root);

            await store.appendJournal("https://rock.example.org", a);
            await store.appendJournal("https://rock.example.org", b);
            await store.removeJournalEntries("https://rock.example.org", [a]);

            expect(await store.readJournal("https://rock.example.org")).toEqual([b]);
        });

        it("leaves the journal alone when nothing matches", async () => {
            const store = new PendingStore(root);

            await store.appendJournal("https://rock.example.org", a);

            const path = join(root, "journal", `${serverFileKey("https://rock.example.org")}.jsonl`);
            const before = await readFile(path, "utf8");

            await store.removeJournalEntries("https://rock.example.org", [b]);
            expect(await readFile(path, "utf8")).toBe(before);
        });

        it("saves and reads the backup setup, and survives a damaged file", async () => {
            const store = new PendingStore(root);

            await store.saveBackupSetups([setup()]);
            expect(await store.readBackupSetups()).toEqual([setup()]);

            await writeFile(join(root, "backup.json"), "{", "utf8");
            expect(await store.readBackupSetups()).toEqual([]);
        });
    });
});
