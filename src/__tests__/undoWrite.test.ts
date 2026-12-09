import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fingerprint } from "../core/pendingDecisions";
import { PendingStore } from "../core/pendingStore";
import { latestUndoable, UNDO_KEEP_DAYS, UNDO_KEEP_PER_SERVER, UndoInput } from "../core/undoHistory";
import { rememberWrite, UNDO_JOURNAL_NOTE, UndoDeps, undoWrite, writeAndRemember } from "../core/undoWrite";

const SERVER = "https://rock.example.org";
const URL_A = `${SERVER}/api/TriumphTech/Magnus/block-handler/9391/content.lava`;
const PLACE = "/Mobile Apps/Sandbox - Jay/App - Jays Junkyard/Blocks/Content/content.lava";
const NOW = new Date("2026-12-08T12:00:00.000Z");
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));
const text = (data: Uint8Array): string => Buffer.from(data).toString("utf8");

/** A stand-in for a server call that fails. */
function refuse(message: string): () => Promise<never> {
    return async () => {
        throw new Error(message);
    };
}

/** A stand-in server write that keeps the content with a line ending added. */
async function normalizingWrite(_url: string, content: Uint8Array): Promise<void> {
    live = `${text(content)}\r\n`;
}

let work: string;
let store: PendingStore;
let live: string;
let writes: string[];
let asked: number;

function input(overrides: Partial<UndoInput> = {}): UndoInput {
    return { serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE, previous: bytes("old"), written: bytes("new"), source: "push", ...overrides };
}

function deps(overrides: Partial<UndoDeps> = {}): UndoDeps {
    return {
        store,
        read: async () => bytes(live),
        write: async (_url, content) => {
            live = text(content);
            writes.push(live);
        },
        confirmChanged: async () => {
            asked++;
            return false;
        },
        now: () => NOW,
        ...overrides
    };
}

beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "magnus-undo-"));
    store = new PendingStore(work);
    live = "new";
    writes = [];
    asked = 0;
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("the undo store", () => {
    it("writes a record into its own folder and reads it back", async () => {
        const kept = await store.recordWrite(input({ note: "Reworded" }), NOW);

        expect(kept).not.toBeNull();
        expect(readdirSync(join(work, "undo"))).toEqual([`https_rock.example.org-${kept?.id}.json`]);
        expect(await store.readUndo(SERVER, kept?.id ?? "")).toEqual(kept);
        expect(await store.listUndo(NOW)).toEqual([kept]);
    });

    it("leaves no temporary files behind", async () => {
        await store.recordWrite(input(), NOW);
        await store.recordWrite(input({ previous: bytes("older") }), NOW);

        expect(readdirSync(join(work, "undo")).filter(name => name.endsWith(".tmp"))).toEqual([]);
    });

    it("records nothing when the content did not change", async () => {
        expect(await store.recordWrite(input({ previous: bytes("same"), written: bytes("same") }), NOW)).toBeNull();
        expect(await store.listUndo(NOW)).toEqual([]);
    });

    it("skips files that are not records, and records stored under the wrong name", async () => {
        const kept = await store.recordWrite(input(), NOW);

        writeFileSync(join(work, "undo", "notes.json"), "{}");
        writeFileSync(join(work, "undo", "https_rock.example.org-0000000000000000.json"), JSON.stringify(kept));

        expect(await store.listUndo(NOW)).toEqual([kept]);
    });

    it("keeps only the newest per server when writing", async () => {
        for (let i = 0; i < UNDO_KEEP_PER_SERVER + 2; i++) {
            await store.recordWrite(input({ previous: bytes(`v${i}`) }), new Date(NOW.getTime() + i * 1000));
        }

        const left = await store.listUndo(new Date(NOW.getTime() + 60000));

        expect(left).toHaveLength(UNDO_KEEP_PER_SERVER);
        expect(text(new Uint8Array(Buffer.from(left[0].previousBase64, "base64")))).toBe(`v${UNDO_KEEP_PER_SERVER + 1}`);
        expect(readdirSync(join(work, "undo"))).toHaveLength(UNDO_KEEP_PER_SERVER);
    });

    it("removes records past the age limit when reading", async () => {
        await store.recordWrite(input(), NOW);

        const later = new Date(NOW.getTime() + (UNDO_KEEP_DAYS * 24 + 1) * 60 * 60 * 1000);

        expect(await store.listUndo(later)).toEqual([]);
        expect(readdirSync(join(work, "undo"))).toEqual([]);
    });

    it("removes one record", async () => {
        const kept = await store.recordWrite(input(), NOW);

        expect(await store.removeUndo(SERVER, kept?.id ?? "")).toBe(true);
        expect(await store.removeUndo(SERVER, kept?.id ?? "")).toBe(false);
        expect(await store.removeUndo(SERVER, "../../etc")).toBe(false);
    });
});

describe("rememberWrite", () => {
    it("never throws, so a write that happened is never reported as failed", async () => {
        const broken = { recordWrite: refuse("disk full") } as unknown as PendingStore;
        const seen: unknown[] = [];

        expect(await rememberWrite(broken, input(), NOW, error => seen.push(error))).toBeNull();
        expect(seen).toHaveLength(1);
    });
});

describe("writeAndRemember", () => {
    const request = { serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE, source: "direct save" as const, content: bytes("saved") };

    it("reads first, writes, and remembers what it replaced", async () => {
        live = "before";

        const kept = await writeAndRemember(request, deps());

        expect(live).toBe("saved");
        expect(kept).toMatchObject({ source: "direct save", previousSha256: fingerprint(bytes("before")), writtenSha256: fingerprint(bytes("saved")) });
        expect(await store.listUndo(NOW)).toEqual([kept]);
    });

    it("still writes when the earlier content cannot be read, and records nothing", async () => {
        const kept = await writeAndRemember(request, deps({ read: refuse("not found") }));

        expect(writes).toEqual(["saved"]);
        expect(kept).toBeNull();
        expect(await store.listUndo(NOW)).toEqual([]);
    });

    it("fails like any save when the write fails, and records nothing", async () => {
        await expect(writeAndRemember(request, deps({ write: refuse("denied") }))).rejects.toThrow("denied");
        expect(await store.listUndo(NOW)).toEqual([]);
    });

    it("records nothing when the save matches the server", async () => {
        live = "saved";

        expect(await writeAndRemember(request, deps())).toBeNull();
    });
});

describe("undoWrite", () => {
    it("puts the earlier version back when the server still holds what was written", async () => {
        const kept = await store.recordWrite(input(), NOW);
        const result = await undoWrite(kept!, deps());

        expect(result.kind).toBe("undone");
        expect(writes).toEqual(["old"]);
        expect(asked).toBe(0);
        expect(await store.readUndo(SERVER, kept!.id)).toBeNull();
        expect((await store.readJournal(SERVER))[0]).toMatchObject({ contentUrl: URL_A, fingerprint: fingerprint(bytes("old")), via: "push", note: UNDO_JOURNAL_NOTE });
    });

    it("records the undo so it can be undone, and the latest undoable is then the undo", async () => {
        const kept = await store.recordWrite(input(), NOW);
        const result = await undoWrite(kept!, deps());

        if (result.kind !== "undone" || !result.redo) {
            throw new Error("expected a redo record");
        }

        const records = await store.listUndo(NOW);

        expect(records).toEqual([result.redo]);
        expect(result.redo).toMatchObject({ source: "undo", previousSha256: fingerprint(bytes("new")), writtenSha256: fingerprint(bytes("old")) });
        expect(latestUndoable(records, SERVER, URL_A)).toEqual(result.redo);

        // Undoing the undo puts the pushed version back.
        const again = await undoWrite(result.redo, deps());

        expect(again.kind).toBe("undone");
        expect(live).toBe("new");
        expect((await store.listUndo(NOW)).map(r => r.source)).toEqual(["undo"]);
    });

    it("removes the record without writing when the server already holds the earlier version", async () => {
        const kept = await store.recordWrite(input(), NOW);

        live = "old";

        expect(await undoWrite(kept!, deps())).toEqual({ kind: "already-undone" });
        expect(writes).toEqual([]);
        expect(await store.listUndo(NOW)).toEqual([]);
    });

    it("asks, and writes nothing, when the file changed since", async () => {
        const kept = await store.recordWrite(input(), NOW);

        live = "edited by someone else";

        expect(await undoWrite(kept!, deps())).toEqual({ kind: "declined" });
        expect(asked).toBe(1);
        expect(writes).toEqual([]);
        expect(await store.listUndo(NOW)).toEqual([kept]);
    });

    it("puts it back anyway once the person confirms, and keeps what it replaced", async () => {
        const kept = await store.recordWrite(input(), NOW);

        live = "edited by someone else";

        const result = await undoWrite(kept!, deps({ confirmChanged: async () => true }));

        expect(result.kind).toBe("undone");
        expect(live).toBe("old");
        expect(result.kind === "undone" && result.redo?.previousSha256).toBe(fingerprint(bytes("edited by someone else")));
    });

    it("keeps the record when the write fails", async () => {
        const kept = await store.recordWrite(input(), NOW);

        await expect(undoWrite(kept!, deps({ write: refuse("denied") }))).rejects.toThrow("denied");
        expect(await store.listUndo(NOW)).toEqual([kept]);
    });

    it("reports when the server stores the earlier version differently", async () => {
        const kept = await store.recordWrite(input(), NOW);
        const result = await undoWrite(kept!, deps({ write: normalizingWrite }));

        expect(result).toMatchObject({ kind: "undone", storedDifferently: true });
    });
});
