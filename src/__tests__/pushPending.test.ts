import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProposal, fingerprint } from "../core/pendingDecisions";
import { PendingStore } from "../core/pendingStore";
import { PushDeps, pushPending } from "../core/pushPending";

const SERVER = "https://rock.example.org";
const URL_A = `${SERVER}/api/TriumphTech/Magnus/mobileapps/1/Home.xaml`;
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));

let work: string;
let store: PendingStore;
let live: string;
let writes: string[];
let asked: string[];
let id: string;

function deps(overrides: Partial<PushDeps> = {}): PushDeps {
    return {
        store,
        read: async () => bytes(live),
        write: async (_url, content) => { live = Buffer.from(content).toString("utf8"); writes.push(live); },
        confirmStale: async path => { asked.push(path); return false; },
        now: () => new Date("2026-12-04T19:30:00.000Z"),
        ...overrides
    };
}

beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), "magnus-push-"));
    store = new PendingStore(work);
    live = "old";
    writes = [];
    asked = [];

    const outcome = buildProposal(null, {
        serverUrl: SERVER, contentUrl: URL_A, displayPath: "/Mobile Applications/My App/Home.xaml",
        proposed: bytes("new"), live: bytes("old"), note: "Reworded", source: "cli"
    }, new Date("2026-12-04T19:00:00.000Z"));

    if (outcome.kind === "no-change") { throw new Error("unreachable"); }
    await store.savePending(outcome.record);
    id = outcome.record.id;
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("pushPending", () => {
    it("writes, journals and clears when the server still holds the base", async () => {
        expect(await pushPending(id, deps())).toMatchObject({ kind: "pushed", storedDifferently: false });
        expect(writes).toEqual(["new"]);
        expect(asked).toEqual([]);
        expect(await store.listPending()).toEqual([]);
        expect(await store.readJournal(SERVER)).toEqual([{
            at: "2026-12-04T19:30:00.000Z",
            contentUrl: URL_A,
            displayPath: "/Mobile Applications/My App/Home.xaml",
            fingerprint: fingerprint(bytes("new")),
            via: "push",
            note: "Reworded"
        }]);
    });

    it("does not write a file that changed on the server unless the person says so", async () => {
        live = "edited by someone else";

        expect(await pushPending(id, deps())).toEqual({ kind: "declined" });
        expect(writes).toEqual([]);
        expect(live).toBe("edited by someone else");
        expect(asked).toEqual(["/Mobile Applications/My App/Home.xaml"]);
        expect(await store.listPending()).toHaveLength(1);
        expect(await store.readJournal(SERVER)).toEqual([]);
    });

    it("leaves an out-of-date change exactly as it was when the push is declined", async () => {
        const before = await store.readPending(id);
        live = "edited by someone else";

        await pushPending(id, deps());

        expect(await store.readPending(id)).toEqual(before);
    });

    it("only asks about a file that changed on the server", async () => {
        let staleSeen = 0;
        const recording = deps({ confirmStale: async () => { staleSeen++; return false; } });

        await pushPending(id, recording);

        expect(staleSeen).toBe(0);
        expect(writes).toEqual(["new"]);
    });

    it("overwrites a changed file once the person confirms", async () => {
        live = "edited by someone else";

        expect(await pushPending(id, deps({ confirmStale: async () => true }))).toMatchObject({ kind: "pushed", storedDifferently: false });
        expect(live).toBe("new");
        expect(await store.listPending()).toEqual([]);
    });

    it("clears without writing when the server already holds the proposal", async () => {
        live = "new";

        expect(await pushPending(id, deps())).toEqual({ kind: "already-applied" });
        expect(writes).toEqual([]);
        expect(await store.listPending()).toEqual([]);
        expect(await store.readJournal(SERVER)).toEqual([]);
    });

    it("keeps the pending change when the write fails", async () => {
        const failing = deps({ write: async () => { throw new Error("Server has denied you access to this resource."); } });

        await expect(pushPending(id, failing)).rejects.toThrow("denied");
        expect(await store.listPending()).toHaveLength(1);
        expect(await store.readJournal(SERVER)).toEqual([]);
    });

    it("reports when the server keeps different bytes, and journals what it kept", async () => {
        const normalizing = deps({ write: async (_url, content) => { live = `${Buffer.from(content).toString("utf8")}\r\n`; } });

        expect(await pushPending(id, normalizing)).toMatchObject({ kind: "pushed", storedDifferently: true });
        expect((await store.readJournal(SERVER))[0].fingerprint).toBe(fingerprint(bytes("new\r\n")));
    });

    it("remembers what the push replaced, so it can be undone", async () => {
        const result = await pushPending(id, deps());

        expect(result.kind === "pushed" && result.undo).toMatchObject({
            source: "push",
            contentUrl: URL_A,
            displayPath: "/Mobile Applications/My App/Home.xaml",
            previousSha256: fingerprint(bytes("old")),
            writtenSha256: fingerprint(bytes("new")),
            note: "Reworded"
        });
        expect(await store.listUndo(new Date("2026-12-04T19:30:00.000Z"))).toHaveLength(1);
    });

    it("remembers a Push Mine Anyway with what it overwrote", async () => {
        live = "edited by someone else";

        const result = await pushPending(id, deps({ confirmStale: async () => true }));

        expect(result.kind === "pushed" && result.undo?.previousSha256).toBe(fingerprint(bytes("edited by someone else")));
    });

    it("still pushes when the undo record cannot be kept", async () => {
        const logged: unknown[] = [];
        const original = store.recordWrite.bind(store);

        store.recordWrite = async () => {
            throw new Error("disk full");
        };

        try {
            expect(await pushPending(id, deps({ log: error => logged.push(error) }))).toMatchObject({ kind: "pushed", undo: null });
        }
        finally {
            store.recordWrite = original;
        }

        expect(live).toBe("new");
        expect(await store.listPending()).toEqual([]);
        expect(logged).toHaveLength(1);
    });

    it("does nothing for a pending change that is gone", async () => {
        await store.removePending(id);

        expect(await pushPending(id, deps())).toEqual({ kind: "missing" });
        expect(writes).toEqual([]);
    });
});
