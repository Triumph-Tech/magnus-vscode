import { describe, expect, it } from "vitest";
import {
    addressPath, ancestorPaths, arrangePending, choosePlace, groupPending, hasKnownPlace, MarkInput, matchNextChild, notFoundInServersMessage,
    pendingInsideTooltip, pendingRowPlace, placeKey, planPendingMarks, planPlaceRepair, serverBadge, shownPlace, tidyPath, unknownPlaceMessage
} from "../core/pendingPlaces";

const SERVER = "https://rock.example.org";
const OTHER = "https://other.example.org";
const CONTENT = "/Mobile Apps/Sandbox - Jay/App - Jays Junkyard/Blocks/[Main] Content - Content/Content";

describe("ancestorPaths", () => {
    it("lists every node above a file, from the server down, and not the file itself", () => {
        expect(ancestorPaths("/Mobile Apps/My App/Home")).toEqual(["/", "/Mobile Apps", "/Mobile Apps/My App"]);
    });

    it("treats a file at the top as sitting directly under the server", () => {
        expect(ancestorPaths("/Readme")).toEqual(["/"]);
    });

    it("ignores doubled and trailing slashes", () => {
        expect(ancestorPaths("//Mobile Apps//My App/Home/")).toEqual(["/", "/Mobile Apps", "/Mobile Apps/My App"]);
        expect(tidyPath("Mobile Apps/My App/")).toBe("/Mobile Apps/My App");
        expect(tidyPath("")).toBe("/");
    });

    it("still includes the real parent when a name contains a slash", () => {
        // The page is named "News/Events"; its real parent is "/Site/News/Events".
        expect(ancestorPaths("/Site/News/Events/Content")).toContain("/Site/News/Events");
    });
});

describe("planPendingMarks", () => {
    const APP = "/Mobile Apps/Sandbox - Jay/App - Jays Junkyard";
    const BLOCK = `${APP}/Blocks/[Main] Content - Content`;
    const HOME = `${APP}/Pages/Home/Content`;
    const ABOUT = `${APP}/Pages/About/Content`;

    /** The rows the Servers list has loaded, as `[path, expanded]` on SERVER. */
    const rows = (...entries: [string, boolean][]): Map<string, boolean> => new Map(entries.map(([path, open]) => [placeKey(SERVER, path), open]));
    const change = (displayPath: string | null, serverUrl = SERVER): MarkInput => ({ serverUrl, displayPath });
    const dotsOf = (plan: ReturnType<typeof planPendingMarks>): Record<string, number> =>
        Object.fromEntries([...plan.dots].map(([key, count]) => [key.split("\n")[1], count]));

    it("draws no dot below a collapsed server, which shows its count only", () => {
        const plan = planPendingMarks([change(CONTENT)], rows(["/", false]));

        expect(dotsOf(plan)).toEqual({});
        expect(plan.serverCounts.get(SERVER)).toBe(1);
    });

    it("puts the dot on the first collapsed row below an open server", () => {
        const plan = planPendingMarks([change(CONTENT)], rows(["/", true], ["/Mobile Apps", false], ["/Website Themes", false]));

        expect(dotsOf(plan)).toEqual({ "/Mobile Apps": 1 });
    });

    it("moves the dot down as rows open, and back up when one closes", () => {
        const open = rows(["/", true], ["/Mobile Apps", true], ["/Mobile Apps/Sandbox - Jay", true], [APP, true], [`${APP}/Blocks`, false]);

        expect(dotsOf(planPendingMarks([change(CONTENT)], open))).toEqual({ [`${APP}/Blocks`]: 1 });

        const closed = new Map(open).set(placeKey(SERVER, "/Mobile Apps/Sandbox - Jay"), false);

        expect(dotsOf(planPendingMarks([change(CONTENT)], closed))).toEqual({ "/Mobile Apps/Sandbox - Jay": 1 });
    });

    it("draws no dot when every row down to the file is open, because the file shows its own mark", () => {
        const open = rows(["/", true], ["/Mobile Apps", true], ["/Mobile Apps/Sandbox - Jay", true], [APP, true], [`${APP}/Blocks`, true], [BLOCK, true], [CONTENT, false]);

        expect(dotsOf(planPendingMarks([change(CONTENT)], open))).toEqual({});
    });

    it("gives changes in sibling branches a mark each", () => {
        const open = rows(["/", true], ["/Mobile Apps", true], ["/Mobile Apps/Sandbox - Jay", true], [APP, true], [`${APP}/Blocks`, false], [`${APP}/Pages`, false]);

        expect(dotsOf(planPendingMarks([change(CONTENT), change(HOME)], open))).toEqual({ [`${APP}/Blocks`]: 1, [`${APP}/Pages`]: 1 });
    });

    it("lets changes under one collapsed row share its single dot, with their count", () => {
        const open = rows(["/", true], ["/Mobile Apps", false]);
        const plan = planPendingMarks([change(CONTENT), change(HOME), change(ABOUT)], open);

        expect(dotsOf(plan)).toEqual({ "/Mobile Apps": 3 });
        expect(pendingInsideTooltip(3)).toBe("3 pending changes inside");
    });

    it("counts a change whose place is not known toward its server only", () => {
        const plan = planPendingMarks([change(null), change(CONTENT)], rows(["/", true], ["/Mobile Apps", false]));

        expect(dotsOf(plan)).toEqual({ "/Mobile Apps": 1 });
        expect(plan.serverCounts.get(SERVER)).toBe(2);
    });

    it("keeps servers apart", () => {
        const plan = planPendingMarks([change(CONTENT, OTHER)], rows(["/", true], ["/Mobile Apps", false]));

        expect(plan.dots.size).toBe(0);
        expect(plan.serverCounts.get(OTHER)).toBe(1);
        expect(plan.serverCounts.has(SERVER)).toBe(false);
    });

    it("passes over a path that names no row, as when a name contains a slash", () => {
        // The page is named "News/Events", so "/Site/News" names no row.
        const plan = planPendingMarks([change("/Site/News/Events/Content")], rows(["/", true], ["/Site", true], ["/Site/News/Events", false]));

        expect(dotsOf(plan)).toEqual({ "/Site/News/Events": 1 });
    });

    it("marks the deepest open row when the file's row is gone, so a change is never left without a mark", () => {
        const plan = planPendingMarks([change(`${APP}/Pages/Renamed/Content`)], rows(["/", true], ["/Mobile Apps", true], ["/Mobile Apps/Sandbox - Jay", true], [APP, true], [`${APP}/Pages`, true]));

        expect(dotsOf(plan)).toEqual({ [`${APP}/Pages`]: 1 });
    });

    it("is empty when nothing is pending", () => {
        const plan = planPendingMarks([], rows(["/", true]));

        expect(plan.dots.size).toBe(0);
        expect(plan.serverCounts.size).toBe(0);
    });
});

describe("words for counts", () => {
    it("says how many changes are inside a row", () => {
        expect(pendingInsideTooltip(1)).toBe("1 pending change inside");
        expect(pendingInsideTooltip(2)).toBe("2 pending changes inside");
    });

    it("shows the number on a server's badge, up to two characters", () => {
        expect(serverBadge(0)).toBeUndefined();
        expect(serverBadge(1)).toEqual({ badge: "1", tooltip: "1 pending change on this server" });
        expect(serverBadge(42)).toEqual({ badge: "42", tooltip: "42 pending changes on this server" });
        expect(serverBadge(99)).toEqual({ badge: "99", tooltip: "99 pending changes on this server" });
        expect(serverBadge(250)).toEqual({ badge: "99", tooltip: "250 pending changes on this server" });
    });
});

describe("groupPending", () => {
    const item = (displayPath: string, id = displayPath): { id: string; displayPath: string } => ({ id, displayPath });

    it("groups by the app and the page and labels the row with the block and file", () => {
        const { groups, loose } = groupPending([item(CONTENT)]);

        expect(loose).toEqual([]);
        expect(groups).toHaveLength(1);
        expect(groups[0].key).toBe("/Mobile Apps/Sandbox - Jay/App - Jays Junkyard");
        expect(groups[0].label).toBe("Sandbox - Jay › App - Jays Junkyard");
        expect(groups[0].rows[0].label).toBe("[Main] Content - Content › Content");
    });

    it("passes over a Blocks, Pages or Zones folder right after the group, and only there", () => {
        expect(pendingRowPlace("/Mobile Apps/A/B/Pages/Home/Content").label).toBe("Home › Content");
        expect(pendingRowPlace("/Mobile Apps/A/B/Zones/Main/Content").label).toBe("Main › Content");
        expect(pendingRowPlace("/Mobile Apps/A/B/Home/Blocks/Content").label).toBe("Home › Blocks › Content");
        expect(pendingRowPlace("/Mobile Apps/A/B/Layouts/Main").label).toBe("Layouts › Main");
    });

    it("keeps a structural folder when it is the only name left, so no row is blank", () => {
        expect(pendingRowPlace("/Mobile Apps/A/B/Blocks")).toEqual({ group: { key: "/Mobile Apps/A/B", label: "A › B" }, label: "Blocks" });
    });

    it("tells five files named Content apart", () => {
        const items = ["Home", "About", "Give", "Events", "Groups"].map(page => item(`/Mobile Apps/Sandbox - Jay/App/Pages/${page}/Content`));
        const labels = groupPending(items).groups[0].rows.map(row => row.label);

        expect(labels).toEqual(["About › Content", "Events › Content", "Give › Content", "Groups › Content", "Home › Content"]);
    });

    it("keeps different apps and themes in different groups, sorted by name", () => {
        const { groups } = groupPending([
            item("/Website Themes/Rock/Styles/theme.css"),
            item("/Mobile Apps/Main App/Home/Content"),
            item("/Mobile Apps/Main App/About/Content")
        ]);

        expect(groups.map(group => group.label)).toEqual(["Main App › About", "Main App › Home", "Rock › Styles"]);
        expect(groups[2].rows.map(row => row.label)).toEqual(["theme.css"]);
    });

    it("gives short paths no group and labels them with every name", () => {
        const { groups, loose } = groupPending([item("/Lava Shortcodes/Accordion"), item("/Readme"), item("/Lava Shortcodes/Accordion/Body")]);

        expect(groups).toEqual([]);
        expect(loose.map(row => row.label)).toEqual(["Lava Shortcodes › Accordion", "Lava Shortcodes › Accordion › Body", "Readme"]);
    });
});

describe("matchNextChild", () => {
    it("finds the child named by the next name", () => {
        expect(matchNextChild(["Pages", "Blocks"], ["Blocks", "Content"])).toEqual({ index: 1, used: 1 });
    });

    it("finds a child whose own name contains a slash", () => {
        expect(matchNextChild(["News", "News/Events"], ["News", "Events", "Content"])).toEqual({ index: 1, used: 2 });
    });

    it("prefers an exact match, then accepts one that differs in letter case", () => {
        expect(matchNextChild(["home", "Home"], ["Home"])).toEqual({ index: 1, used: 1 });
        expect(matchNextChild(["home"], ["Home"])).toEqual({ index: 0, used: 1 });
    });

    it("returns null when nothing matches", () => {
        expect(matchNextChild(["Pages"], ["Blocks"])).toBeNull();
        expect(matchNextChild([], ["Blocks"])).toBeNull();
    });

    it("explains a missing name plainly", () => {
        expect(notFoundInServersMessage("Blocks")).toBe("Magnus could not find Blocks in the Servers list. It may have been renamed or removed on the server.");
    });
});

const BLOCK_URL = `${SERVER}/api/TriumphTech/Magnus/FileContent/block-handler/9391/content.lava`;

describe("telling a real place from an internal address", () => {
    it("works out what older versions stored when the place was not known", () => {
        expect(addressPath(BLOCK_URL)).toBe("/FileContent/block-handler/9391/content.lava");
        expect(addressPath(`${SERVER}/api/triumphtech/magnus/Mobile%20Apps/1?x=1`)).toBe("/Mobile Apps/1");
    });

    it("accepts a real place from the Servers list", () => {
        expect(hasKnownPlace({ contentUrl: BLOCK_URL, displayPath: CONTENT })).toBe(true);
        expect(hasKnownPlace({ contentUrl: BLOCK_URL, displayPath: CONTENT, displayPathKnown: true })).toBe(true);
    });

    it("rejects an internal address stored by an older version, without a flag", () => {
        expect(hasKnownPlace({ contentUrl: BLOCK_URL, displayPath: "/FileContent/block-handler/9391/content.lava" })).toBe(false);
    });

    it("compares against the record's own address, not a fixed word", () => {
        const url = `${SERVER}/api/TriumphTech/Magnus/ThemeFiles/7/site.css`;

        expect(hasKnownPlace({ contentUrl: url, displayPath: "/ThemeFiles/7/site.css" })).toBe(false);
        expect(hasKnownPlace({ contentUrl: url, displayPath: "/FileContent/whatever" })).toBe(true);
    });

    it("rejects a record marked as not known, and an empty path", () => {
        expect(hasKnownPlace({ contentUrl: BLOCK_URL, displayPath: "content.lava", displayPathKnown: false })).toBe(false);
        expect(hasKnownPlace({ contentUrl: BLOCK_URL, displayPath: "/" })).toBe(false);
    });

    it("shows the file name alone for a change whose place is not known", () => {
        expect(shownPlace({ contentUrl: BLOCK_URL, displayPath: "/FileContent/block-handler/9391/content.lava" })).toBe("content.lava");
        expect(shownPlace({ contentUrl: BLOCK_URL, displayPath: CONTENT })).toBe(CONTENT);
    });
});

describe("choosePlace", () => {
    it("prefers what the tree knows right now", () => {
        expect(choosePlace(BLOCK_URL, CONTENT, "/Old/Place/Content")).toEqual({ displayPath: CONTENT, displayPathKnown: true });
    });

    it("falls back to the place remembered from an earlier session", () => {
        expect(choosePlace(BLOCK_URL, null, CONTENT)).toEqual({ displayPath: CONTENT, displayPathKnown: true });
    });

    it("never takes an internal address from either source", () => {
        expect(choosePlace(BLOCK_URL, "/FileContent/block-handler/9391/content.lava", CONTENT)).toEqual({ displayPath: CONTENT, displayPathKnown: true });
    });

    it("stores just the file name, marked as not known, when neither knows", () => {
        expect(choosePlace(BLOCK_URL, null, null)).toEqual({ displayPath: "content.lava", displayPathKnown: false });
    });
});

describe("planPlaceRepair", () => {
    const unknown = {
        id: "abc", contentUrl: BLOCK_URL, displayPath: "content.lava", displayPathKnown: false,
        createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z", baseFingerprint: "f", baseContentBase64: "b"
    };

    it("gives the record its real place and keeps everything else", () => {
        const repaired = planPlaceRepair(unknown, CONTENT);
        const { displayPathKnown: _dropped, ...rest } = unknown;

        expect(repaired).toEqual({ ...rest, displayPath: CONTENT });
        expect(repaired && "displayPathKnown" in repaired).toBe(false);
    });

    it("repairs a record from an older version that holds an internal address", () => {
        const legacy = { contentUrl: BLOCK_URL, displayPath: "/FileContent/block-handler/9391/content.lava" };

        expect(planPlaceRepair(legacy, CONTENT)).toEqual({ contentUrl: BLOCK_URL, displayPath: CONTENT });
    });

    it("leaves a record alone when its place is already known, or no real place was found", () => {
        expect(planPlaceRepair({ contentUrl: BLOCK_URL, displayPath: CONTENT }, "/Other/Place")).toBeNull();
        expect(planPlaceRepair(unknown, null)).toBeNull();
        expect(planPlaceRepair(unknown, "/FileContent/block-handler/9391/content.lava")).toBeNull();
    });
});

describe("arrangePending with places not known yet", () => {
    const known = { contentUrl: `${SERVER}/api/TriumphTech/Magnus/b/1/Content`, displayPath: CONTENT };
    const flagged = { contentUrl: BLOCK_URL, displayPath: "content.lava", displayPathKnown: false };
    const legacy = { contentUrl: `${SERVER}/api/TriumphTech/Magnus/FileContent/block-handler/12/template.lava`, displayPath: "/FileContent/block-handler/12/template.lava" };

    it("puts changes with no known place directly under the server, by file name, and never in a group", () => {
        const { groups, loose } = arrangePending([known, flagged, legacy]);

        expect(groups.map(group => group.label)).toEqual(["Sandbox - Jay › App - Jays Junkyard"]);
        expect(loose.map(row => [row.label, row.placeUnknown])).toEqual([["content.lava", true], ["template.lava", true]]);
    });

    it("says plainly how to teach Magnus the place", () => {
        expect(unknownPlaceMessage("content.lava")).toBe(
            "Magnus does not know yet where content.lava sits in the Servers list. Open the Servers list down to the file once, and Magnus will remember it."
        );
    });
});
