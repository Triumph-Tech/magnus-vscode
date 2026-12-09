import { describe, expect, it } from "vitest";
import {
    alreadyLiveMessage, directServersTooltip, discardedManyMessage, discardedMessage, modeStatusText, modeStatusTooltip, pushedManyMessage,
    pushedMessage, reviewIdFrom, reviewPath, reviewQuery, reviewTitle, serverChangesTitle, shortcutText, staleMessage
} from "../core/reviewFlow";

const ID = "0123456789abcdef";

describe("review URIs", () => {
    it("names each side in words, so breadcrumbs say whose it is", () => {
        expect(reviewPath("pending", "content.lava")).toBe("/Your pending change/content.lava");
        expect(reviewPath("live", "content.lava")).toBe("/On the server now/content.lava");
        expect(reviewPath("base", "content.lava")).toBe("/When you saved your change/content.lava");
    });

    it("carries the record id in the query and reads it back", () => {
        expect(reviewQuery(ID)).toBe(`id=${ID}`);
        expect(reviewIdFrom(reviewPath("pending", "content.lava"), reviewQuery(ID))).toBe(ID);
        expect(reviewIdFrom("/On the server now/x", `other=1&id=${ID}`)).toBe(ID);
    });

    it("still reads the id from URIs made before the readable folders", () => {
        expect(reviewIdFrom(`/${ID}/content.lava`, "")).toBe(ID);
    });

    it("finds no id in anything else", () => {
        expect(reviewIdFrom("/Your pending change/content.lava", "")).toBe("");
        expect(reviewIdFrom("/Your pending change/content.lava", "id=../../etc")).toBe("");
        expect(reviewIdFrom("/Your pending change/content.lava", "id=%E0%A4%A")).toBe("");
    });
});

describe("review wording", () => {
    it("says which side is which in the tab title", () => {
        expect(reviewTitle("content.lava")).toBe("content.lava (Server ↔ Mine)");
        expect(serverChangesTitle("content.lava")).toBe("content.lava (Before ↔ Server Now)");
    });

    it("uses the file name in messages", () => {
        expect(pushedMessage("content.lava", "rock.example.org")).toBe("content.lava is now live on rock.example.org.");
        expect(discardedMessage("content.lava")).toBe("Your change to content.lava was thrown away. The server was not changed.");
        expect(staleMessage("content.lava")).toBe("content.lava was changed on the server after you saved your change. Nothing was pushed. Compare the two sides, then choose Push Mine Anyway or Discard Mine.");
        expect(alreadyLiveMessage("content.lava")).toContain("content.lava");
        expect(pushedManyMessage(3)).toBe("3 changes are now live.");
        expect(discardedManyMessage(2)).toBe("2 changes were thrown away. The server was not changed.");
    });

    it("shows the shortcut the way this computer writes it", () => {
        expect(shortcutText("darwin", "push")).toBe("Cmd+Enter");
        expect(shortcutText("win32", "push")).toBe("Ctrl+Enter");
        expect(shortcutText("linux", "review")).toBe("Ctrl+Shift+Enter");
    });
});

describe("mode in the status bar", () => {
    it("shows the Magnus icon and one word", () => {
        expect(modeStatusText("direct")).toBe("$(magnus-logo)  Direct mode");
        expect(modeStatusText("propose")).toBe("$(magnus-logo)  Review mode");
    });

    it("puts the server and the explanation in the tooltip", () => {
        expect(modeStatusTooltip("direct", "rock.example.org")).toBe(
            "Direct mode on rock.example.org. Saving a file, or a change from an AI agent, goes live on this server at once. Click to switch to Review mode."
        );
        expect(modeStatusTooltip("propose", "rock.example.org")).toBe(
            "Review mode on rock.example.org. Saving a file, or a change from an AI agent, waits in the Pending list until you push it. Click to switch to Direct mode."
        );
        expect(directServersTooltip(["a.org"])).toContain("Direct mode on a.org.");
        expect(directServersTooltip(["a.org", "b.org"])).toContain("Direct mode on a.org, b.org. ");
    });

    it("never says staging or assistant, and uses no dashes", () => {
        const all = [modeStatusTooltip("direct", "h"), modeStatusTooltip("propose", "h"), directServersTooltip(["h", "i"])].join(" ");

        expect(all).not.toMatch(/staging|assistant/i);
        expect(all).not.toMatch(/\u2014|--/);
    });
});

describe("showFileAfterTidyUp", () => {
    it("brings the file forward only when it already had its own tab", async () => {
        const { showFileAfterTidyUp } = await import("../core/reviewFlow");

        // The file was open beside its review: go back to it.
        expect(showFileAfterTidyUp(true, true, false)).toBe(true);
        expect(showFileAfterTidyUp(true, false, true)).toBe(true);
        // Reviewed from the Pending list with the file never opened: no new tab.
        expect(showFileAfterTidyUp(false, true, false)).toBe(false);
        expect(showFileAfterTidyUp(false, true, true)).toBe(false);
        // Pushed from the list with nothing open: nothing to show.
        expect(showFileAfterTidyUp(true, false, false)).toBe(false);
    });
});
