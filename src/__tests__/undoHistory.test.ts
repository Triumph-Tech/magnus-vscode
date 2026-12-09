import { describe, expect, it } from "vitest";
import { fingerprint } from "../core/pendingDecisions";
import { pendingViewBadge } from "../core/reviewFlow";
import {
    alreadyUndoneMessage, beforeAfterTitle, buildUndoRecord, changedSinceDetail, changedSinceQuestion, classifyUndo, latestUndoable, notSignedInUndoMessage,
    nothingToUndoMessage, parseUndoRecord, planUndoRetention, previousBytes, recentRowText, recordForUndo, serverNowEarlierTitle, shortAgo, timeAgo, UNDO_KEEP_DAYS,
    UNDO_KEEP_PER_SERVER, UNDO_MAX_CONTENT_BYTES, UndoInput, undoneMessage, undoQuery, UndoRecord, undoRefFrom, undoSideFrom, undoSidePath, recentRows, writtenBytes
} from "../core/undoHistory";

const SERVER = "https://rock.example.org";
const URL_A = `${SERVER}/api/TriumphTech/Magnus/block-handler/9391/content.lava`;
const URL_B = `${SERVER}/api/TriumphTech/Magnus/block-handler/9392/content.lava`;
const PLACE = "/Mobile Apps/Sandbox - Jay/App - Jays Junkyard/Blocks/[Main] Content - Content/content.lava";
const NOW = new Date("2026-12-08T12:00:00.000Z");
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));

function input(overrides: Partial<UndoInput> = {}): UndoInput {
    return {
        serverUrl: SERVER,
        contentUrl: URL_A,
        displayPath: PLACE,
        previous: bytes("old"),
        written: bytes("new"),
        source: "push",
        ...overrides
    };
}

let counter = 0;

function record(overrides: Partial<UndoRecord> = {}, base: Partial<UndoInput> = {}): UndoRecord {
    counter++;
    const built = buildUndoRecord(input(base), NOW, counter.toString(16).padStart(16, "0"));

    if (!built) {
        throw new Error("unreachable");
    }

    return { ...built, ...overrides };
}

const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * 60000).toISOString();

describe("buildUndoRecord", () => {
    it("keeps the earlier and written content with their fingerprints", () => {
        const built = buildUndoRecord(input({ note: "  Reworded  ", serverUrl: "HTTPS://Rock.Example.org/" }), NOW, "0123456789abcdef");

        expect(built).toEqual({
            version: 1,
            id: "0123456789abcdef",
            serverUrl: SERVER,
            contentUrl: URL_A,
            displayPath: PLACE,
            previousBase64: Buffer.from("old").toString("base64"),
            previousSha256: fingerprint(bytes("old")),
            writtenBase64: Buffer.from("new").toString("base64"),
            writtenSha256: fingerprint(bytes("new")),
            at: NOW.toISOString(),
            source: "push",
            note: "Reworded"
        });
        expect(Buffer.from(previousBytes(built as UndoRecord)).toString("utf8")).toBe("old");
        expect(Buffer.from(writtenBytes(built as UndoRecord)).toString("utf8")).toBe("new");
    });

    it("says when the place is not known, and gives a random id by default", () => {
        const built = buildUndoRecord(input({ displayPath: "content.lava", displayPathKnown: false }), NOW);

        expect(built?.displayPathKnown).toBe(false);
        expect(built?.id).toMatch(/^[a-f0-9]{16}$/);
    });

    it("records nothing when the earlier content could not be read", () => {
        expect(buildUndoRecord(input({ previous: null }), NOW)).toBeNull();
    });

    it("records nothing when the write changed nothing", () => {
        expect(buildUndoRecord(input({ previous: bytes("same"), written: bytes("same") }), NOW)).toBeNull();
    });

    it("records nothing for a file over the size cap, before or after", () => {
        const big = new Uint8Array(UNDO_MAX_CONTENT_BYTES + 1);
        const atCap = new Uint8Array(UNDO_MAX_CONTENT_BYTES);

        expect(UNDO_MAX_CONTENT_BYTES).toBe(2 * 1024 * 1024);
        expect(buildUndoRecord(input({ previous: big }), NOW)).toBeNull();
        expect(buildUndoRecord(input({ written: big }), NOW)).toBeNull();
        expect(buildUndoRecord(input({ previous: atCap }), NOW)).not.toBeNull();
    });
});

describe("parseUndoRecord", () => {
    it("reads back what was written", () => {
        const built = record({}, { note: "x" });

        expect(parseUndoRecord(JSON.stringify(built))).toEqual(built);
    });

    it("refuses anything that is not a whole record", () => {
        const built = record();

        expect(parseUndoRecord("not json")).toBeNull();
        expect(parseUndoRecord(JSON.stringify({ ...built, version: 2 }))).toBeNull();
        expect(parseUndoRecord(JSON.stringify({ ...built, id: "../escape" }))).toBeNull();
        expect(parseUndoRecord(JSON.stringify({ ...built, source: "agent" }))).toBeNull();
        expect(parseUndoRecord(JSON.stringify({ ...built, previousBase64: 1 }))).toBeNull();
        expect(parseUndoRecord(JSON.stringify({ ...built, at: "whenever" }))).toBeNull();
    });

    it("refuses a record whose file is on another server", () => {
        expect(parseUndoRecord(JSON.stringify(record({ contentUrl: "https://elsewhere.example.org/api/TriumphTech/Magnus/x" })))).toBeNull();
    });
});

describe("planUndoRetention", () => {
    it("keeps the newest per server and removes the rest", () => {
        const many = Array.from({ length: UNDO_KEEP_PER_SERVER + 3 }, (_, i) => record({ at: minutesAgo(i) }));
        const other = record({ serverUrl: "https://other.example.org", contentUrl: "https://other.example.org/api/TriumphTech/Magnus/x", at: minutesAgo(100) });
        const { keep, remove } = planUndoRetention([...many].reverse().concat(other), NOW);

        expect(UNDO_KEEP_PER_SERVER).toBe(20);
        expect(keep).toHaveLength(UNDO_KEEP_PER_SERVER + 1);
        expect(keep).toContain(other);
        expect(remove.map(r => r.id).sort()).toEqual(many.slice(UNDO_KEEP_PER_SERVER).map(r => r.id).sort());
    });

    it("removes anything older than the age limit", () => {
        const fresh = record({ at: minutesAgo(UNDO_KEEP_DAYS * 24 * 60 - 1) });
        const old = record({ at: minutesAgo(UNDO_KEEP_DAYS * 24 * 60 + 1) });
        const { keep, remove } = planUndoRetention([old, fresh], NOW);

        expect(UNDO_KEEP_DAYS).toBe(14);
        expect(keep).toEqual([fresh]);
        expect(remove).toEqual([old]);
    });
});

describe("classifyUndo", () => {
    const built = record();

    it("is clean when the server still holds what the write put there", () => {
        expect(classifyUndo(built, fingerprint(bytes("new")))).toBe("clean");
    });

    it("is already undone when the server holds the earlier content", () => {
        expect(classifyUndo(built, fingerprint(bytes("old")))).toBe("already-undone");
    });

    it("has changed since when the server holds anything else", () => {
        expect(classifyUndo(built, fingerprint(bytes("someone else")))).toBe("changed-since");
    });
});

describe("latestUndoable", () => {
    it("picks the newest record for the file on its server", () => {
        const older = record({ at: minutesAgo(10) });
        const newer = record({ at: minutesAgo(2) });
        const otherFile = record({ at: minutesAgo(1) }, { contentUrl: URL_B });

        expect(latestUndoable([older, otherFile, newer], "HTTPS://rock.example.org", URL_A)).toBe(newer);
        expect(latestUndoable([older, newer], "https://other.example.org", URL_A)).toBeUndefined();
        expect(latestUndoable([], SERVER, URL_A)).toBeUndefined();
    });
});

describe("recordForUndo", () => {
    it("records the undo so it can itself be undone", () => {
        const undone = record({}, { note: "Reworded", displayPathKnown: false, displayPath: "content.lava" });
        const redo = recordForUndo(undone, bytes("new"), bytes("old"), NOW, "fedcba9876543210");

        expect(redo).toMatchObject({
            id: "fedcba9876543210",
            source: "undo",
            contentUrl: URL_A,
            displayPath: "content.lava",
            displayPathKnown: false,
            previousSha256: fingerprint(bytes("new")),
            writtenSha256: fingerprint(bytes("old"))
        });
        expect(redo?.note).toBeUndefined();
    });

    it("records nothing when the undo changed nothing", () => {
        expect(recordForUndo(record(), bytes("old"), bytes("old"), NOW)).toBeNull();
    });
});

describe("shortAgo", () => {
    it("says how long ago in as few letters as it can", () => {
        expect(shortAgo(minutesAgo(0), NOW)).toBe("now");
        expect(shortAgo(minutesAgo(3), NOW)).toBe("3m");
        expect(shortAgo(minutesAgo(150), NOW)).toBe("2h");
        expect(shortAgo(minutesAgo(3 * 24 * 60 + 5), NOW)).toBe("3d");
    });
});

describe("timeAgo", () => {
    it("says how long ago in plain words", () => {
        expect(timeAgo(minutesAgo(0), NOW)).toBe("just now");
        expect(timeAgo(new Date(NOW.getTime() + 5000).toISOString(), NOW)).toBe("just now");
        expect(timeAgo(minutesAgo(1), NOW)).toBe("1 minute ago");
        expect(timeAgo(minutesAgo(5), NOW)).toBe("5 minutes ago");
        expect(timeAgo(minutesAgo(60), NOW)).toBe("1 hour ago");
        expect(timeAgo(minutesAgo(150), NOW)).toBe("2 hours ago");
        expect(timeAgo(minutesAgo(24 * 60), NOW)).toBe("yesterday");
        expect(timeAgo(minutesAgo(3 * 24 * 60 + 5), NOW)).toBe("3 days ago");
    });
});

describe("recentRows", () => {
    const file = (id: string, minutes: number, source: UndoRecord["source"], contentUrl = "https://rock.example.org/api/x/1"): UndoRecord =>
        record({ id, at: minutesAgo(minutes), source, contentUrl });

    it("shows one row per file, its newest write", () => {
        const rows = recentRows([file("a", 9, "push"), file("b", 5, "push"), file("c", 7, "push", "https://rock.example.org/api/x/2")]);

        expect(rows.map(row => [row.record.id, row.undone])).toEqual([["b", false], ["c", false]]);
    });

    it("stands undone after one undo, and live again after a second", () => {
        expect(recentRows([file("a", 9, "push"), file("u1", 5, "undo")])[0]).toMatchObject({ record: { id: "u1" }, undone: true });
        expect(recentRows([file("a", 9, "push"), file("u1", 5, "undo"), file("u2", 3, "undo")])[0]).toMatchObject({ record: { id: "u2" }, undone: false });
    });

    it("starts over with a new push", () => {
        expect(recentRows([file("u1", 9, "undo"), file("p", 3, "push")])[0]).toMatchObject({ record: { id: "p" }, undone: false });
    });
});

describe("recentRowText", () => {
    it("labels the row as a pending row is labelled and names the app and page after the time", () => {
        const text = recentRowText(record({ at: minutesAgo(5) }), NOW, false);

        expect(text.label).toBe("[Main] Content - Content › content.lava");
        expect(text.description).toBe("5m  ·  Sandbox - Jay › App - Jays Junkyard");
        expect(text.tooltip).toContain(PLACE);
        expect(text.tooltip).toContain("Pushed from the Pending list on rock.example.org, 5 minutes ago.");
    });

    it("marks a row that stands undone, and names the server when there are several", () => {
        const text = recentRowText(record({ at: minutesAgo(1), source: "undo" }, { displayPath: "/Themes/Rock" }), NOW, true, true);

        expect(text.label).toBe("Themes › Rock");
        expect(text.description).toBe("undone  ·  1m  ·  rock.example.org");
        expect(text.tooltip).toContain("Redo makes your change live again.");
    });

    it("shows a change made live again like any other row", () => {
        const text = recentRowText(record({ at: minutesAgo(1), source: "undo" }, { displayPath: "/Themes/Rock" }), NOW, false, false);

        expect(text.description).toBe("1m");
    });

    it("shows only the file name when its place is not known", () => {
        const text = recentRowText(record({ source: "cli" }, { displayPath: "content.lava", displayPathKnown: false, note: "From the agent" }), NOW, false);

        expect(text.label).toBe("content.lava");
        expect(text.description).toBe("now");
        expect(text.tooltip).toContain("Written by an AI agent in Direct mode");
        expect(text.tooltip).toContain("From the agent");
    });

    it("says where a direct save came from", () => {
        expect(recentRowText(record({ source: "direct save" }), NOW, false).tooltip).toContain("Saved in Direct mode");
    });
});

describe("words for Undo", () => {

    it("builds the messages", () => {
        expect(undoneMessage("content.lava", false)).toBe("Put back the earlier version of content.lava.");
        expect(undoneMessage("content.lava", true)).toBe("Put back the earlier version of content.lava. Your pending change for it is still waiting.");
        expect(alreadyUndoneMessage("content.lava")).toBe("The server already has the earlier version of content.lava. Nothing was changed.");
        expect(nothingToUndoMessage("content.lava")).toBe("Magnus has nothing to undo for content.lava.");
        expect(notSignedInUndoMessage("rock.example.org")).toContain("not signed in to rock.example.org");
        expect(changedSinceQuestion("content.lava")).toBe("content.lava was changed on the server after this push. Put the earlier version back anyway?");
        expect(changedSinceDetail(false)).not.toContain("pending");
        expect(changedSinceDetail(true)).toContain("A pending change for this file is still waiting.");
    });

    it("titles the comparisons", () => {
        expect(beforeAfterTitle("content.lava")).toBe("content.lava (Before ↔ After)");
        expect(serverNowEarlierTitle("content.lava")).toBe("content.lava (Server Now ↔ Earlier Version)");
    });

    it("uses no em dashes or double hyphens in anything a person reads", () => {
        const all = [
            undoneMessage("a", true), alreadyUndoneMessage("a"), nothingToUndoMessage("a"),
            notSignedInUndoMessage("h"), changedSinceQuestion("a"), changedSinceDetail(true), recentRowText(record(), NOW, true).tooltip
        ];

        for (const text of all) {
            expect(text).not.toMatch(/\u2014|--/);
        }
    });
});

describe("comparison URIs", () => {
    it("round trips the side and the record", () => {
        const built = record();

        expect(undoSidePath("before", "content.lava")).toBe("/Before/content.lava");
        expect(undoSideFrom("/Earlier version/content.lava")).toBe("earlier");
        expect(undoSideFrom("/Somewhere/content.lava")).toBeNull();
        expect(undoRefFrom(undoQuery(built))).toEqual({ serverUrl: SERVER, id: built.id });
        expect(undoRefFrom("server=x&id=nothex")).toBeNull();
        expect(undoRefFrom("")).toBeNull();
    });
});

describe("pendingViewBadge", () => {
    it("counts pending changes only, never recent writes", () => {
        expect(pendingViewBadge({ pending: 0, recentWrites: 5 })).toBeUndefined();
        expect(pendingViewBadge({ pending: 1, recentWrites: 0 })).toEqual({ value: 1, tooltip: "1 pending change" });
        expect(pendingViewBadge({ pending: 3, recentWrites: 12 })).toEqual({ value: 3, tooltip: "3 pending changes" });
    });
});
