import { describe, expect, it } from "vitest";
import {
    backupChoiceChanges,
    backupChoices,
    backupKindOf,
    choiceAppliedStatus,
    choiceDescription,
    choiceLabel,
    findBackupCandidates,
    IBackupCandidate,
    nameList,
    stopChoiceDetail,
    stopChoiceQuestion,
    unlistedMessage
} from "../core/backup/backupChoice";
import { backupRowNote, folderTakenMessage } from "../core/backup/backupMessages";
import type { IBackupServerSetup } from "../core/backup/backupSetup";
import type { BackupDescriptor, FetchChildren } from "../core/backup/backupSource";

const G = "/api/TriumphTech/Magnus/GetTreeItems";
const MOBILE = `${G}/mobileapps/`;
const APP3 = `${G}/mobileapps/app/3`;
const APP4 = `${G}/mobileapps/app/4`;
const THEMES = `${G}/themes/`;
const THEME = `${G}/themes/theme/Stark`;
const SHORTCODES = `${G}/shortcodes/`;
const FILES = `${G}/filesystem/`;
const TARGET = { owner: "example", repo: "rock-backup", branch: "main", baseFolder: "example.org" };

const folder = (displayName: string, uri: string): BackupDescriptor => ({ displayName, uri, isFolder: true });

function server(tree: Record<string, BackupDescriptor[] | Error>): { fetch: FetchChildren; calls: (string | undefined)[] } {
    const calls: (string | undefined)[] = [];
    const fetch: FetchChildren = async uri => {
        calls.push(uri);
        const answer = tree[uri ?? "top"];

        if (answer instanceof Error) {
            throw answer;
        }
        return answer ?? [];
    };

    return { fetch, calls };
}

const TREE = {
    top: [
        folder("Mobile Apps", MOBILE),
        folder("Themes", THEMES),
        folder("Lava Shortcodes", SHORTCODES),
        folder("Server Filesystem", FILES),
        { displayName: "readme.txt", uri: `${G}/x`, isFolder: false }
    ],
    [MOBILE]: [folder("Main App", APP3), folder("Sandbox", APP4)],
    [THEMES]: [folder("Stark", THEME)],
    [FILES]: [folder("App_Data", `${G}/filesystem/App_Data`)]
};

function setup(roots: IBackupServerSetup["roots"]): IBackupServerSetup {
    return { serverUrl: "https://rock.example.org", ...TARGET, roots };
}

describe("backupKindOf", () => {
    it("groups the items that can be backed up", () => {
        expect(backupKindOf(APP3)).toBe("mobile");
        expect(backupKindOf(`${G}/appletvapps/app/2`)).toBe("appletv");
        expect(backupKindOf(THEME)).toBe("theme");
        expect(backupKindOf(`${G}/lavaapplication/lavaapplication/7`)).toBe("lava");
        expect(backupKindOf(SHORTCODES)).toBe("collection");
        expect(backupKindOf(`${G}/aiskills/`)).toBe("collection");
        expect(backupKindOf(`${G}/persisteddatasets/`)).toBe("collection");
        expect(backupKindOf(MOBILE)).toBeNull();
        expect(backupKindOf(`${APP3}/pages`)).toBeNull();
        expect(backupKindOf(null)).toBeNull();
    });
});

describe("findBackupCandidates", () => {
    it("finds items at the top and one level down, following the descriptors", async () => {
        const { fetch, calls } = server(TREE);
        const { candidates, unlisted } = await findBackupCandidates(fetch);

        expect(candidates.map(c => [c.displaySegments, c.uri, c.kind])).toEqual(expect.arrayContaining([
            [["Mobile Apps", "Main App"], APP3, "mobile"],
            [["Mobile Apps", "Sandbox"], APP4, "mobile"],
            [["Themes", "Stark"], THEME, "theme"],
            [["Lava Shortcodes"], SHORTCODES, "collection"]
        ]));
        expect(candidates).toHaveLength(4);
        expect(unlisted).toEqual([]);
        // Never inside an item that can be backed up, never deeper than one level.
        expect(calls).not.toContain(SHORTCODES);
        expect(calls).not.toContain(APP3);
        expect(calls).not.toContain(`${G}/filesystem/App_Data`);
    });

    it("names the folders it could not list and keeps the rest", async () => {
        const { fetch } = server({ ...TREE, [MOBILE]: new Error("403") });
        const { candidates, unlisted } = await findBackupCandidates(fetch);

        expect(unlisted).toEqual(["Mobile Apps"]);
        expect(candidates.map(c => c.uri).sort()).toEqual([SHORTCODES, THEME].sort());
    });

    it("fails when the top of the tree cannot be listed", async () => {
        const { fetch } = server({ top: new Error("offline") });

        await expect(findBackupCandidates(fetch)).rejects.toThrow("offline");
    });
});

const MAIN: IBackupCandidate = { displaySegments: ["Mobile Apps", "Main App"], uri: APP3, kind: "mobile" };
const SANDBOX: IBackupCandidate = { displaySegments: ["Mobile Apps", "Sandbox"], uri: APP4, kind: "mobile" };
const STARK: IBackupCandidate = { displaySegments: ["Themes", "Stark"], uri: THEME, kind: "theme" };
const CODES: IBackupCandidate = { displaySegments: ["Lava Shortcodes"], uri: SHORTCODES, kind: "collection" };

describe("backupChoices", () => {
    it("ticks what is backed up and groups by kind, then name", () => {
        const choices = backupChoices([CODES, STARK, SANDBOX, MAIN], setup([{ displaySegments: ["Themes", "Stark"], uri: THEME, backedUpAt: "2026-12-01T00:00:00Z" }]));

        expect(choices.map(c => [choiceLabel(c), c.kind, c.picked, choiceDescription(c)])).toEqual([
            ["Main App", "mobile", false, ""],
            ["Sandbox", "mobile", false, ""],
            ["Stark", "theme", true, ""],
            ["Lava Shortcodes", "collection", false, ""]
        ]);
        expect(new Set(choices.map(c => c.key)).size).toBe(4);
    });

    it("matches a renamed item by its URI", () => {
        const choices = backupChoices([MAIN], setup([{ displaySegments: ["Mobile Apps", "Old Name"], uri: APP3, backedUpAt: null }]));

        expect(choices).toHaveLength(1);
        expect(choices[0]).toMatchObject({ picked: true, root: { displaySegments: ["Mobile Apps", "Old Name"] } });
        expect(choiceDescription(choices[0])).toBe("");
    });

    it("keeps an item backed up but not found, ticked, at the end", () => {
        const choices = backupChoices([MAIN], setup([{ displaySegments: ["Mobile Apps", "Gone"], uri: `${G}/mobileapps/app/9`, backedUpAt: null }]));

        expect(choices.map(c => [choiceLabel(c), c.kind, c.picked])).toEqual([["Main App", "mobile", false], ["Gone", "missing", true]]);
        expect(choiceDescription(choices[1])).toBe("not found on the server right now");
    });

    it("works for a server with no backup yet", () => {
        expect(backupChoices([MAIN], undefined).map(c => c.picked)).toEqual([false]);
    });
});

describe("backupChoiceChanges", () => {
    const current = setup([
        { displaySegments: ["Themes", "Stark"], uri: THEME, backedUpAt: "2026-12-01T00:00:00Z" },
        { displaySegments: ["Mobile Apps", "Gone"], uri: null, backedUpAt: null }
    ]);
    const choices = backupChoices([MAIN, SANDBOX, STARK, CODES], current);
    const keyOf = (name: string): string => choices.find(c => choiceLabel(c) === name)!.key;

    it("changes nothing when the ticks are left as they were", () => {
        const picked = new Set(choices.filter(c => c.picked).map(c => c.key));

        expect(backupChoiceChanges(choices, picked)).toEqual({ add: [], stop: [] });
    });

    it("adds newly ticked items and stops unticked ones", () => {
        const changes = backupChoiceChanges(choices, new Set([keyOf("Main App"), keyOf("Lava Shortcodes"), keyOf("Gone")]));

        expect(changes.add).toEqual([MAIN, CODES]);
        expect(changes.stop).toEqual([current.roots[0]]);
    });

    it("stops an item not found only when the person unticks it", () => {
        expect(backupChoiceChanges(choices, new Set([keyOf("Stark")])).stop).toEqual([current.roots[1]]);
    });

    it("never stops a backed up item that was not in the list", () => {
        const shown = backupChoices([MAIN], undefined);

        expect(backupChoiceChanges(shown, new Set()).stop).toEqual([]);
    });
});

describe("choice messages", () => {
    const stark = { displaySegments: ["Themes", "Stark"], uri: THEME, backedUpAt: null };
    const main = { displaySegments: ["Mobile Apps", "Main App"], uri: APP3, backedUpAt: null };

    it("lists names plainly", () => {
        expect(nameList(["A"])).toBe("A");
        expect(nameList(["A", "B"])).toBe("A and B");
        expect(nameList(["A", "B", "C"])).toBe("A, B and C");
    });

    it("says that stopping deletes nothing from GitHub", () => {
        expect(stopChoiceQuestion([stark])).toBe("Stop backing up Stark?");
        expect(stopChoiceDetail([stark], [], TARGET)).toBe("Nothing is deleted from example/rock-backup. Its files already backed up stay there, and Magnus stops updating them.");
        expect(stopChoiceDetail([stark, main], [CODES], TARGET)).toBe(
            "Nothing is deleted from example/rock-backup. Their files already backed up stay there, and Magnus stops updating them.\n\nLava Shortcodes will start being backed up."
        );
    });

    it("sums up what changed for the status bar", () => {
        expect(choiceAppliedStatus({ add: [MAIN, CODES], stop: [] })).toBe("Backing up Main App and Lava Shortcodes.");
        expect(choiceAppliedStatus({ add: [], stop: [stark] })).toBe("Stopped backing up Stark. Its files are still in the repository.");
        expect(choiceAppliedStatus({ add: [MAIN], stop: [stark, main] })).toBe("Backing up Main App. Stopped backing up Stark and Main App. Their files are still in the repository.");
    });

    it("says which folders could not be listed", () => {
        expect(unlistedMessage("https://rock.example.org", ["Mobile Apps"])).toBe(
            "Magnus could not list Mobile Apps on rock.example.org, so items there are not in the list. Items already backed up there stay backed up."
        );
    });

    it("refuses a folder another server uses, in plain words", () => {
        expect(folderTakenMessage("https://rock.example.org", "example.org", "example.org-sandbox")).toBe(
            "rock.example.org already backs up into the folder example.org on this branch. Choose another folder, such as example.org-sandbox, so the two servers stay apart."
        );
        expect(folderTakenMessage("https://rock.example.org", "")).toBe(
            "rock.example.org already backs up into the top of the repository on this branch. Choose another folder, so the two servers stay apart."
        );
    });

    it("describes a backed up row in the Servers list", () => {
        expect(backupRowNote(TARGET, "2026-12-04T10:00:00.000Z", () => "Dec 4, 10:00")).toEqual({
            description: "",
            tooltip: "Backed up to example/rock-backup on the branch main, in the folder example.org.\nLast backed up Dec 4, 10:00."
        });
        expect(backupRowNote({ ...TARGET, baseFolder: "" }, null)).toEqual({
            description: "",
            tooltip: "Backed up to example/rock-backup on the branch main, at the top of the repository.\nNot backed up from this computer yet."
        });
    });

    it("uses no long dashes or double hyphens", () => {
        const texts = [
            stopChoiceDetail([stark, main], [CODES], TARGET),
            choiceAppliedStatus({ add: [MAIN], stop: [stark] }),
            unlistedMessage("https://rock.example.org", ["A", "B"]),
            folderTakenMessage("https://rock.example.org", "example.org", "example.org-sandbox"),
            backupRowNote(TARGET, null).tooltip
        ];

        for (const text of texts) {
            expect(text).not.toMatch(/\u2014|\u2013|-{2}/);
        }
    });
});
