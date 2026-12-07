import { describe, expect, it } from "vitest";
import {
    baseBytes, buildProposal, classifyPush, fingerprint, modeFor, parsePendingRecord, pendingId, PendingRecord, proposedBytes
} from "../core/pendingDecisions";

const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));
const SERVER = "https://rock.example.org";
const URL_A = "https://rock.example.org/api/TriumphTech/Magnus/mobileapps/1/pages/2/content.xaml";
const NOW = new Date("2026-12-04T19:00:00.000Z");
const LATER = new Date("2026-12-04T20:00:00.000Z");

function propose(existing: PendingRecord | null, proposed: string, live: string, note?: string, at: Date = NOW) {
    return buildProposal(existing, {
        serverUrl: SERVER, contentUrl: URL_A, displayPath: "/Mobile Applications/App/Home/Content.xaml",
        proposed: bytes(proposed), live: bytes(live), note, source: "cli"
    }, at);
}

describe("fingerprint", () => {
    it("is the lowercase hex sha256 of the bytes", () => {
        expect(fingerprint(bytes("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    });
});

describe("buildProposal", () => {
    it("holds nothing when the proposal equals the live content", () => {
        expect(propose(null, "same", "same")).toEqual({ kind: "no-change" });
    });

    it("creates a record carrying the live fingerprint as its base", () => {
        const outcome = propose(null, "new", "old", "  Moved the card  ");

        expect(outcome.kind).toBe("created");
        if (outcome.kind === "no-change") { throw new Error("unreachable"); }
        expect(outcome.record.baseFingerprint).toBe(fingerprint(bytes("old")));
        expect(outcome.record.note).toBe("Moved the card");
        expect(outcome.record.serverUrl).toBe(SERVER);
        expect(outcome.record.createdAt).toBe("2026-12-04T19:00:00.000Z");
        expect(Buffer.from(proposedBytes(outcome.record)).toString("utf8")).toBe("new");
    });

    it("keeps the first base and creation time when proposing again", () => {
        const first = propose(null, "v1", "old", "first note");
        if (first.kind === "no-change") { throw new Error("unreachable"); }

        // The server moved to "changed by someone" between the two proposals.
        const second = propose(first.record, "v2", "changed by someone", undefined, LATER);

        expect(second.kind).toBe("replaced");
        if (second.kind === "no-change") { throw new Error("unreachable"); }
        expect(second.record.id).toBe(first.record.id);
        expect(second.record.baseFingerprint).toBe(fingerprint(bytes("old")));
        expect(second.record.createdAt).toBe("2026-12-04T19:00:00.000Z");
        expect(second.record.updatedAt).toBe("2026-12-04T20:00:00.000Z");
        expect(second.record.note).toBe("first note");
        expect(Buffer.from(proposedBytes(second.record)).toString("utf8")).toBe("v2");
    });
});

describe("buildProposal place", () => {
    const input = {
        serverUrl: SERVER, contentUrl: URL_A, displayPath: "content.xaml",
        proposed: bytes("new"), live: bytes("old"), source: "editor" as const
    };

    it("marks a place that is not known, and leaves the mark out otherwise", () => {
        const unknown = buildProposal(null, { ...input, displayPathKnown: false }, NOW);
        const known = buildProposal(null, { ...input, displayPath: "/Mobile Applications/App/Home/Content.xaml", displayPathKnown: true }, NOW);

        expect(unknown.kind !== "no-change" && unknown.record.displayPathKnown).toBe(false);
        expect(known.kind !== "no-change" && "displayPathKnown" in known.record).toBe(false);
    });
});

describe("buildProposal base content", () => {
    const text = (value: Uint8Array | null): string | null => value ? Buffer.from(value).toString("utf8") : null;
    const withBase = (existing: PendingRecord | null, proposed: string, live: string, at: Date = NOW) => buildProposal(existing, {
        serverUrl: SERVER, contentUrl: URL_A, displayPath: "/Mobile Applications/App/Home/Content.xaml",
        proposed: bytes(proposed), live: bytes(live), baseContent: bytes(live), source: "editor"
    }, at);

    it("keeps a copy of the live content when the caller supplies it", () => {
        const outcome = withBase(null, "new", "old");
        if (outcome.kind === "no-change") { throw new Error("unreachable"); }

        expect(text(baseBytes(outcome.record))).toBe("old");
    });

    it("stores no copy when the caller leaves it out, as older callers do", () => {
        const outcome = propose(null, "new", "old");
        if (outcome.kind === "no-change") { throw new Error("unreachable"); }

        expect(baseBytes(outcome.record)).toBeNull();
        expect("baseContentBase64" in outcome.record).toBe(false);
    });

    it("keeps the first copy when proposing again, even though the server moved", () => {
        const first = withBase(null, "v1", "old");
        if (first.kind === "no-change") { throw new Error("unreachable"); }

        const second = withBase(first.record, "v2", "changed by someone", LATER);
        if (second.kind === "no-change") { throw new Error("unreachable"); }

        expect(text(baseBytes(second.record))).toBe("old");
    });

    it("fills in a missing copy only when it is exactly the original base", () => {
        const first = propose(null, "v1", "old");
        if (first.kind === "no-change") { throw new Error("unreachable"); }

        const moved = withBase(first.record, "v2", "changed by someone", LATER);
        const same = withBase(first.record, "v2", "old", LATER);
        if (moved.kind === "no-change" || same.kind === "no-change") { throw new Error("unreachable"); }

        expect(baseBytes(moved.record)).toBeNull();
        expect(text(baseBytes(same.record))).toBe("old");
    });
});

describe("classifyPush", () => {
    const base = fingerprint(bytes("old"));
    const proposed = fingerprint(bytes("new"));

    it("is clean when the server still holds the base", () => {
        expect(classifyPush(base, base, proposed)).toBe("clean");
    });

    it("is stale when the server holds anything else, even one byte different", () => {
        expect(classifyPush(base, fingerprint(bytes("old\n")), proposed)).toBe("stale");
    });

    it("is already applied when the server holds the proposal", () => {
        expect(classifyPush(base, proposed, proposed)).toBe("already-applied");
    });
});

describe("pendingId", () => {
    it("is the same for one file however the server URL is written", () => {
        expect(pendingId("HTTPS://Rock.Example.org/", URL_A)).toBe(pendingId(SERVER, URL_A));
    });

    it("differs between files and between servers", () => {
        expect(pendingId(SERVER, URL_A)).not.toBe(pendingId(SERVER, `${URL_A}2`));
        expect(pendingId(SERVER, URL_A)).not.toBe(pendingId("https://sandbox.example.org", URL_A));
    });
});

describe("parsePendingRecord", () => {
    const made = propose(null, "new", "old");
    if (made.kind === "no-change") { throw new Error("unreachable"); }
    const record = made.record;

    it("reads back what buildProposal wrote", () => {
        expect(parsePendingRecord(JSON.stringify(record))).toEqual(record);
    });

    it("still reads a record written before base content existed", () => {
        expect("baseContentBase64" in record).toBe(false);
        expect(parsePendingRecord(JSON.stringify(record))?.id).toBe(record.id);
    });

    it("reads back base content, and drops one that is not text instead of losing the record", () => {
        const withCopy = { ...record, baseContentBase64: Buffer.from("old").toString("base64") };

        expect(parsePendingRecord(JSON.stringify(withCopy))).toEqual(withCopy);

        const broken = parsePendingRecord(JSON.stringify({ ...record, baseContentBase64: 42 }));

        expect(broken?.id).toBe(record.id);
        expect(broken && baseBytes(broken)).toBeNull();
    });

    it("reads back a place marked as not known, and drops a mark that is not true or false", () => {
        const unknown = { ...record, displayPath: "content.xaml", displayPathKnown: false };

        expect(parsePendingRecord(JSON.stringify(unknown))).toEqual(unknown);
        expect("displayPathKnown" in record).toBe(false);

        const odd = parsePendingRecord(JSON.stringify({ ...record, displayPathKnown: "no" }));

        expect(odd?.id).toBe(record.id);
        expect(odd && "displayPathKnown" in odd).toBe(false);
    });

    it("rejects text that is not a record", () => {
        expect(parsePendingRecord("not json")).toBeNull();
        expect(parsePendingRecord("[]")).toBeNull();
        expect(parsePendingRecord(JSON.stringify({ ...record, version: 99 }))).toBeNull();
        expect(parsePendingRecord(JSON.stringify({ ...record, contentBase64: undefined }))).toBeNull();
    });

    it("rejects a record whose content URL is on a different server", () => {
        const elsewhere = "https://production.example.org/api/TriumphTech/Magnus/x";
        const forged = { ...record, contentUrl: elsewhere, id: pendingId(SERVER, elsewhere) };

        expect(parsePendingRecord(JSON.stringify(forged))).toBeNull();
    });

    it("rejects a record whose id does not match its file", () => {
        expect(parsePendingRecord(JSON.stringify({ ...record, id: "0000000000000000" }))).toBeNull();
    });
});

describe("modeFor", () => {
    it("is propose unless the server was switched to direct", () => {
        expect(modeFor({}, SERVER)).toBe("propose");
        expect(modeFor({ [SERVER]: "direct" }, "https://ROCK.example.org/")).toBe("direct");
        expect(modeFor({ [SERVER]: "anything else" }, SERVER)).toBe("propose");
        expect(modeFor({ "https://other.example.org": "direct" }, SERVER)).toBe("propose");
    });
});
