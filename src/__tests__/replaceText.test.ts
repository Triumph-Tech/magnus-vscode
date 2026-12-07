import { describe, expect, it } from "vitest";
import { applyReplacements, decodeUtf8Text, describeReplaceFailure } from "../core/replaceText";

describe("applyReplacements", () => {
    it("replaces text that occurs once and leaves the rest alone", () => {
        expect(applyReplacements("<A>old</A>\n", [{ old: "old", new: "new" }]))
            .toEqual({ ok: true, content: "<A>new</A>\n", applied: 1 });
    });

    it("deletes text when the new text is empty", () => {
        expect(applyReplacements("one two three", [{ old: " two", new: "" }]))
            .toEqual({ ok: true, content: "one three", applied: 1 });
    });

    it("fails when the old text is not there", () => {
        expect(applyReplacements("abc", [{ old: "x", new: "y" }])).toEqual({ ok: false, index: 0, matches: 0 });
    });

    it("fails when the old text is there more than once, counting overlaps", () => {
        expect(applyReplacements("a b a", [{ old: "a", new: "c" }])).toEqual({ ok: false, index: 0, matches: 2 });
        expect(applyReplacements("aaa", [{ old: "aa", new: "b" }])).toEqual({ ok: false, index: 0, matches: 2 });
    });

    it("applies edits in order, each to the result of the one before", () => {
        expect(applyReplacements("red", [{ old: "red", new: "green" }, { old: "green", new: "blue" }]))
            .toEqual({ ok: true, content: "blue", applied: 2 });
    });

    it("names the edit that failed and returns no content", () => {
        expect(applyReplacements("one two", [{ old: "one", new: "1" }, { old: "three", new: "3" }]))
            .toEqual({ ok: false, index: 1, matches: 0 });
    });

    it("does not treat $ patterns in the new text specially", () => {
        expect(applyReplacements("x", [{ old: "x", new: "$& $1 $$" }]))
            .toEqual({ ok: true, content: "$& $1 $$", applied: 1 });
    });

    it("retries with CRLF when the file uses CRLF and the old text has bare line feeds", () => {
        expect(applyReplacements("a\r\nb\r\nc\r\n", [{ old: "a\nb", new: "x\ny" }]))
            .toEqual({ ok: true, content: "x\r\ny\r\nc\r\n", applied: 1 });
    });

    it("does not convert line endings when the old text matches as given", () => {
        expect(applyReplacements("a\nb\r\nc", [{ old: "a\nb", new: "x\ny" }]))
            .toEqual({ ok: true, content: "x\ny\r\nc", applied: 1 });
    });

    it("keeps a byte order mark and the missing trailing newline", () => {
        expect(applyReplacements("﻿<A>old</A>", [{ old: "old", new: "new" }]))
            .toEqual({ ok: true, content: "﻿<A>new</A>", applied: 1 });
    });
});

describe("describeReplaceFailure", () => {
    it("says which edit failed, how many matches, and that nothing changed", () => {
        expect(describeReplaceFailure({ index: 1, matches: 3 }, 2))
            .toBe("Edit 2 of 2 failed: its old text was found 3 times, so it is not clear which one to change. Include more of the surrounding text so it matches once. Nothing was changed.");
        expect(describeReplaceFailure({ index: 0, matches: 0 }, 1))
            .toBe("The edit failed: its old text was not found in the file (0 matches). Check spaces, line breaks and capitals against the file. Nothing was changed.");
    });
});

describe("decodeUtf8Text", () => {
    it("keeps a byte order mark so the bytes round trip", () => {
        const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
        const text = decodeUtf8Text(bytes);

        expect(text).toBe("﻿hi");
        expect(new Uint8Array(Buffer.from(text as string, "utf8"))).toEqual(bytes);
    });

    it("refuses bytes that are not UTF-8", () => {
        expect(decodeUtf8Text(new Uint8Array([0xff, 0xfe, 0x00]))).toBeNull();
    });
});
