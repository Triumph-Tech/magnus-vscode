import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { baseBytes, fingerprint } from "../core/pendingDecisions";
import { PendingStore } from "../core/pendingStore";
import { SaveRequest, stagedContent, stageSave } from "../core/stagedEditing";

const SERVER = "https://rock.example.org";
const URL_A = `${SERVER}/api/TriumphTech/Magnus/mobileapps/1/Home.xaml`;
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));
const text = (value: Uint8Array | null): string | null => value ? Buffer.from(value).toString("utf8") : null;

let work: string;
let store: PendingStore;
let live: string;

function save(content: string, at = "2026-12-04T19:50:00.000Z"): SaveRequest {
    return {
        serverUrl: SERVER, contentUrl: URL_A, displayPath: "/Mobile Applications/My App/Home.xaml",
        content: bytes(content), readLive: async () => bytes(live), now: () => new Date(at)
    };
}

beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "magnus-stage-"));
    store = new PendingStore(work);
    live = "old";
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("stageSave", () => {
    it("stores a place marked as not known, and replaces it once a later save knows the place", async () => {
        await stageSave(store, { ...save("first"), displayPath: "Home.xaml", displayPathKnown: false });

        let [record] = await store.listPending();

        expect(record.displayPath).toBe("Home.xaml");
        expect(record.displayPathKnown).toBe(false);

        await stageSave(store, save("second", "2026-12-04T20:00:00.000Z"));
        [record] = await store.listPending();

        expect(record.displayPath).toBe("/Mobile Applications/My App/Home.xaml");
        expect("displayPathKnown" in record).toBe(false);
    });

    it("keeps a known place on a later save that does not know it", async () => {
        await stageSave(store, save("first"));
        await stageSave(store, { ...save("second", "2026-12-04T20:00:00.000Z"), displayPath: "Home.xaml", displayPathKnown: false });

        const [record] = await store.listPending();

        expect(record.displayPath).toBe("/Mobile Applications/My App/Home.xaml");
        expect("displayPathKnown" in record).toBe(false);
    });

    it("holds a save in staging mode, which is the default", async () => {
        const outcome = await stageSave(store, save("mine"));

        expect(outcome.kind).toBe("held");
        expect(outcome.kind === "held" && outcome.first).toBe(true);

        const [record] = await store.listPending();

        expect(record.source).toBe("editor");
        expect(record.baseFingerprint).toBe(fingerprint(bytes("old")));
        expect(text(await stagedContent(store, SERVER, URL_A))).toBe("mine");
    });

    it("replaces the held version on the next save and keeps the first base", async () => {
        await stageSave(store, save("first"));
        live = "changed by someone else";

        const outcome = await stageSave(store, save("second", "2026-12-04T20:00:00.000Z"));

        expect(outcome.kind === "held" && outcome.first).toBe(false);

        const records = await store.listPending();

        expect(records).toHaveLength(1);
        expect(records[0].baseFingerprint).toBe(fingerprint(bytes("old")));
        expect(text(baseBytes(records[0]))).toBe("old");
        expect(text(await stagedContent(store, SERVER, URL_A))).toBe("second");
    });

    it("clears the held version when a save puts the file back to what is live", async () => {
        await stageSave(store, save("mine"));

        expect(await stageSave(store, save("old"))).toEqual({ kind: "matches-live", cleared: true });
        expect(await store.listPending()).toEqual([]);
        expect(await stagedContent(store, SERVER, URL_A)).toBeNull();
    });

    it("holds nothing when an unchanged file is saved", async () => {
        expect(await stageSave(store, save("old"))).toEqual({ kind: "matches-live", cleared: false });
        expect(await store.listPending()).toEqual([]);
    });

    it("sends the save to the server in direct mode and holds nothing", async () => {
        await store.setMode(SERVER, "direct");

        expect(await stageSave(store, save("mine"))).toEqual({ kind: "write-live" });
        expect(await store.listPending()).toEqual([]);
    });
});

describe("stagedContent", () => {
    it("is null when nothing is held", async () => {
        expect(await stagedContent(store, SERVER, URL_A)).toBeNull();
    });

    it("shows the server's version in direct mode even when a change is waiting", async () => {
        await stageSave(store, save("mine"));
        await store.setMode(SERVER, "direct");

        expect(await stagedContent(store, SERVER, URL_A)).toBeNull();
        expect(await store.listPending()).toHaveLength(1);
    });

    it("does not show one server's held change on another server", async () => {
        await stageSave(store, save("mine"));

        expect(await stagedContent(store, "https://sandbox.example.org", URL_A)).toBeNull();
    });
});
