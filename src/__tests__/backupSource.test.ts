import { describe, expect, it } from "vitest";
import { mapBackupPaths } from "../core/backup/backupPaths";
import {
    BackupCancelled,
    BackupDescriptor,
    BackupReadError,
    entriesFromFlatTree,
    FetchChildren,
    isBackupRootUri,
    locateRoot,
    pageUnits,
    queuedReads,
    shouldBackUpFile,
    walkSubtree
} from "../core/backup/backupSource";
import { developerCommitMessage } from "../core/backup/commitMessages";

const SERVER = "https://rock.example.org";
const API = "/api/TriumphTech/Magnus";
const TREE = `${API}/GetTreeItems/mobileapps`;
const FILE = `${API}/FileContent/mobileapps`;
const APP_URI = `${TREE}/app/3`;
const APP = ["Mobile Apps", "Main App"];

const folder = (displayName: string, uri: string, parentUri: string | null = null): BackupDescriptor => ({ displayName, uri, isFolder: true, parentUri });
const file = (displayName: string, uri: string, parentUri: string | null = null, extra: Partial<BackupDescriptor> = {}): BackupDescriptor => ({ displayName, uri, isFolder: false, parentUri, ...extra });

/**
 * A small mobile app as the server lists it: two pages, one a child of the
 * other, with blocks, the wrappers the volume filter drops, and app settings.
 */
const PAGES = `${TREE}/app/3/pages`;
const HOME = `${TREE}/app/3/page/10`;
const HOME_BLOCKS = `${TREE}/app/3/page/10/blocks`;
const ABOUT = `${TREE}/app/3/page/11`;
const SETTINGS = `${TREE}/app/3/settings`;

const FLAT: BackupDescriptor[] = [
    folder("Pages", PAGES),
    folder("Home", HOME, PAGES),
    file("Metadata", `${FILE}/page-metadata/10/metadata.json`, HOME),
    folder("Blocks", HOME_BLOCKS, HOME),
    file("Hero", `${FILE}/block-handler/20/content.xaml`, HOME_BLOCKS),
    file("Hero Pre", `${API}/FileContent/block-handler/20/pre-content`, HOME_BLOCKS),
    file("Hero Post", `${API}/FileContent/block-handler/20/post-content`, HOME_BLOCKS),
    folder("About", ABOUT, HOME),
    file("Metadata", `${FILE}/page-metadata/11/metadata.json`, ABOUT),
    file("Body", `${FILE}/block-handler/21/content.lava`, ABOUT),
    folder("Settings", SETTINGS, APP_URI),
    file("CSS Styles", `${FILE}/app-settings/3/styles.css`, SETTINGS),
    file("Flyout", `${FILE}/app-settings/3/flyout-xaml.lava`, SETTINGS),
    file("Read Only", `${FILE}/app-settings/3/info.txt`, SETTINGS, { disableOpenFile: true }),
    file("Orphan", `${FILE}/block-handler/99/content.xaml`, `${TREE}/nowhere`)
];

/** The same app answered one folder at a time, as `GetTreeItems` does. */
function fetchFromFlat(items: readonly BackupDescriptor[], root: string): { fetch: FetchChildren; calls: (string | undefined)[] } {
    const calls: (string | undefined)[] = [];
    const fetch: FetchChildren = async uri => {
        calls.push(uri);
        return items
            .filter(i => (uri === root ? !i.parentUri || i.parentUri === root : i.parentUri === uri))
            .map(({ parentUri: _parentUri, ...rest }) => rest);
    };

    return { fetch, calls };
}

const EXPECTED = [
    ["Mobile Apps/Main App/Pages/Home/About/Body", `${SERVER}${FILE}/block-handler/21/content.lava`],
    ["Mobile Apps/Main App/Pages/Home/About/Metadata", `${SERVER}${FILE}/page-metadata/11/metadata.json`],
    ["Mobile Apps/Main App/Pages/Home/Blocks/Hero", `${SERVER}${FILE}/block-handler/20/content.xaml`],
    ["Mobile Apps/Main App/Pages/Home/Metadata", `${SERVER}${FILE}/page-metadata/10/metadata.json`],
    ["Mobile Apps/Main App/Settings/CSS Styles", `${SERVER}${FILE}/app-settings/3/styles.css`]
];

describe("isBackupRootUri", () => {
    it("offers mobile apps, Apple TV apps, themes, Lava applications and the three collections", () => {
        for (const uri of [
            APP_URI,
            `${API}/GetTreeItems/appletvapps/app/4`,
            `${API}/GetTreeItems/themes/theme/Rock`,
            `${API}/GetTreeItems/lavaapplication/lavaapplication/2`,
            `${API}/GetTreeItems/shortcodes/`,
            `${API}/GetTreeItems/aiskills`,
            `${API}/GetTreeItems/persisteddatasets/`
        ]) {
            expect(isBackupRootUri(uri)).toBe(true);
        }
    });

    it("does not offer servers, Server Filesystem, websites, groups or pages inside an app", () => {
        for (const uri of ["", null, undefined, `${API}/GetTreeItems/root`, `${API}/GetTreeItems/serverfs`, `${API}/GetTreeItems/websites/site/1`, TREE, HOME]) {
            expect(isBackupRootUri(uri)).toBe(false);
        }
    });
});

describe("shouldBackUpFile", () => {
    it("keeps content and drops folders, items without content, items that cannot be opened and filtered wrappers", () => {
        expect(shouldBackUpFile(file("Hero", `${FILE}/block-handler/20/content.xaml`))).toBe(true);
        expect(shouldBackUpFile(folder("Pages", PAGES))).toBe(false);
        expect(shouldBackUpFile({ displayName: "x", uri: null, isFolder: false })).toBe(false);
        expect(shouldBackUpFile(file("x", `${FILE}/a.txt`, null, { disableOpenFile: true }))).toBe(false);
        expect(shouldBackUpFile(file("Pre", `${API}/FileContent/block-handler/20/pre-content`))).toBe(false);
    });
});

describe("entriesFromFlatTree", () => {
    it("follows parent links from the root and keeps only what the volume filter keeps", () => {
        const entries = entriesFromFlatTree(SERVER, APP, APP_URI, FLAT);

        expect(entries.map(e => [e.displaySegments.join("/"), e.contentUrl])).toEqual(EXPECTED);
    });

    it("takes the file name, with its extension, from the content address", () => {
        const entries = entriesFromFlatTree(SERVER, APP, APP_URI, FLAT);

        expect(entries.map(e => e.fileName)).toEqual(["content.lava", "metadata.json", "content.xaml", "metadata.json", "styles.css"]);
    });

    it("drops a folder the filter prunes together with everything under it, and survives a loop", () => {
        const looped = [folder("A", "/a"), folder("B", "/b", "/a"), folder("A again", "/a", "/b"), file("F", `${FILE}/x/f.txt`, "/b")];

        expect(entriesFromFlatTree(SERVER, ["X"], "/root", looped).map(e => e.displaySegments)).toEqual([["X", "A", "B", "F"]]);
    });

    it("carries the hash the server reported, lowercased, and drops anything that is not a sha256", () => {
        const hashed = [
            file("Good", `${FILE}/x/good.txt`, null, { hash: "AB".repeat(32) }),
            file("Short", `${FILE}/x/short.txt`, null, { hash: "abc" }),
            file("Null", `${FILE}/x/null.txt`, null, { hash: null }),
            file("None", `${FILE}/x/none.txt`)
        ];
        const byName = new Map(entriesFromFlatTree(SERVER, ["X"], "/root", hashed).map(e => [e.displaySegments[1], e.sha256]));

        expect(byName.get("Good")).toBe("ab".repeat(32));
        expect(byName.get("Short")).toBeUndefined();
        expect(byName.get("Null")).toBeUndefined();
        expect(byName.get("None")).toBeUndefined();
    });
});

describe("walkSubtree", () => {
    it("lists the same files as the bulk listing, one folder at a time", async () => {
        const { fetch, calls } = fetchFromFlat(FLAT, APP_URI);
        const entries = await walkSubtree(fetch, SERVER, APP, APP_URI, { concurrency: 2 });

        expect(entries).toEqual(entriesFromFlatTree(SERVER, APP, APP_URI, FLAT));
        // The root, Pages, Home, Blocks, About and Settings: one listing each.
        expect(calls.sort()).toEqual([APP_URI, PAGES, HOME, HOME_BLOCKS, ABOUT, SETTINGS].sort());
    });

    it("stops with the error when a listing fails, so a partial list is never used", async () => {
        const { fetch } = fetchFromFlat(FLAT, APP_URI);
        const failing: FetchChildren = uri => (uri === HOME_BLOCKS ? Promise.reject(new Error("Server has denied you access to this resource.")) : fetch(uri));

        await expect(walkSubtree(failing, SERVER, APP, APP_URI)).rejects.toThrow("denied");
    });

    it("stops when cancelled", async () => {
        const { fetch } = fetchFromFlat(FLAT, APP_URI);

        await expect(walkSubtree(fetch, SERVER, APP, APP_URI, { isCancelled: () => true })).rejects.toBeInstanceOf(BackupCancelled);
    });

    it("reports each folder listed", async () => {
        const { fetch } = fetchFromFlat(FLAT, APP_URI);
        const seen: number[] = [];

        await walkSubtree(fetch, SERVER, APP, APP_URI, { onFolder: n => seen.push(n) });
        expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    });
});

describe("locateRoot", () => {
    const tree: Record<string, BackupDescriptor[]> = {
        "": [folder("Mobile Apps", TREE), folder("Themes", `${API}/GetTreeItems/themes`)],
        [TREE]: [folder("Main App", APP_URI), folder("Other App", `${TREE}/app/4`)]
    };
    const fetch: FetchChildren = async uri => tree[uri ?? ""] ?? [];

    it("walks down by display names", async () => {
        expect(await locateRoot(fetch, { displaySegments: APP, uri: APP_URI })).toEqual({ descriptor: tree[TREE][0], displaySegments: APP });
        expect(await locateRoot(fetch, { displaySegments: ["mobile apps", "main app"], uri: null })).toEqual({ descriptor: tree[TREE][0], displaySegments: ["mobile apps", "main app"] });
    });

    it("finds a renamed item by its URI and reports its new names", async () => {
        expect(await locateRoot(fetch, { displaySegments: ["Mobile Apps", "Old Name"], uri: `${TREE}/app/4` }))
            .toEqual({ descriptor: tree[TREE][1], displaySegments: ["Mobile Apps", "Other App"] });
    });

    it("prefers the URI when another item took the old name", async () => {
        expect(await locateRoot(fetch, { displaySegments: APP, uri: `${TREE}/app/4` }))
            .toEqual({ descriptor: tree[TREE][1], displaySegments: ["Mobile Apps", "Other App"] });
    });

    it("keeps the item with the old name when the URI changed shape", async () => {
        expect(await locateRoot(fetch, { displaySegments: APP, uri: "/old/shape/3" })).toEqual({ descriptor: tree[TREE][0], displaySegments: APP });
    });

    it("gives null when the item is gone", async () => {
        expect(await locateRoot(fetch, { displaySegments: ["Mobile Apps", "Gone"], uri: `${TREE}/app/9` })).toBeNull();
        expect(await locateRoot(fetch, { displaySegments: ["Mobile Apps", "Gone"], uri: null })).toBeNull();
    });
});

describe("pageUnits", () => {
    it("counts a page for each folder holding page metadata, child pages on their own", () => {
        const entries = entriesFromFlatTree(SERVER, APP, APP_URI, FLAT);
        const units = pageUnits(entries)!;
        const { paths } = mapBackupPaths(entries);
        const key = (url: string): string | null => units.keyOf(paths.get(`${SERVER}${url}`)!);

        expect(key(`${FILE}/block-handler/20/content.xaml`)).toBe("mobile apps/main app/pages/home");
        expect(key(`${FILE}/page-metadata/10/metadata.json`)).toBe("mobile apps/main app/pages/home");
        expect(key(`${FILE}/block-handler/21/content.lava`)).toBe("mobile apps/main app/pages/home/about");
        expect(key(`${FILE}/app-settings/3/styles.css`)).toBeNull();
    });

    it("gives the developer commit a page count", () => {
        const entries = entriesFromFlatTree(SERVER, APP, APP_URI, FLAT);
        const { paths } = mapBackupPaths(entries);
        const files = [...paths.values()].map(path => ({ path, kind: "changed" as const }));
        const subject = developerCommitMessage({ host: "rock.example.org", scope: "Main App", files, units: pageUnits(entries) }).split("\n")[0];

        expect(subject).toBe("Magnus push: rock.example.org Main App, 2 pages (5 files)");
    });

    it("gives nothing when there are no pages, so the subject counts files", () => {
        expect(pageUnits([{ displaySegments: ["Themes", "Rock", "theme.css"], fileName: "theme.css", contentUrl: `${SERVER}/x/theme.css` }])).toBeUndefined();
    });
});

describe("queuedReads", () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({ displaySegments: ["App", `F${i}`], fileName: `f${i}.txt`, contentUrl: `${SERVER}/f${i}` }));

    it("reads only the files asked for, at most the limit at once, in the order asked", async () => {
        let active = 0;
        let peak = 0;
        const started: string[] = [];
        const files = queuedReads(entries, async url => {
            started.push(url);
            active++;
            peak = Math.max(peak, active);
            await new Promise(resolve => setTimeout(resolve, 1));
            active--;
            return new Uint8Array(Buffer.from(url));
        }, { concurrency: 4 });

        expect(started).toEqual([]);

        // Ask for every other file first, then await them, as runBackup does.
        const asked = files.filter((_, i) => i % 2 === 1);
        const reads = asked.map(each => each.read());

        for (let i = 0; i < asked.length; i++) {
            expect(Buffer.from(await reads[i]).toString()).toBe(asked[i].contentUrl);
        }
        expect(peak).toBe(4);
        expect(started).toEqual(asked.map(e => e.contentUrl));
        expect(await asked[0].read()).toBe(await reads[0]);
        expect(started.length).toBe(asked.length);
    });

    it("passes on the hash the listing reported", () => {
        const [withHash, without] = queuedReads([{ ...entries[0], sha256: "a".repeat(64) }, entries[1]], async () => new Uint8Array());

        expect(withHash.sha256).toBe("a".repeat(64));
        expect(without.sha256).toBeUndefined();
    });

    it("names the file that failed and starts nothing after it", async () => {
        const started: string[] = [];
        const files = queuedReads(entries, async url => {
            started.push(url);
            if (url.endsWith("/f2")) {
                throw new Error("Requested resource was not found.");
            }
            await new Promise(resolve => setTimeout(resolve, 1));
            return new Uint8Array();
        }, { concurrency: 2 });

        const reads = files.map(f => f.read());

        await reads[0];
        await reads[1];

        const failure = await reads[2].then(() => new Error("no failure"), (error: unknown) => error as Error);

        expect(failure).toBeInstanceOf(BackupReadError);
        expect(failure.message).toBe("Magnus could not read App / F2 from the server (Requested resource was not found). The backup stopped and nothing was changed in the repository.");
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(started.length).toBeLessThanOrEqual(4);
    });

    it("stops reading when cancelled", async () => {
        let cancelled = false;
        const files = queuedReads(entries, async () => {
            cancelled = true;
            return new Uint8Array();
        }, { concurrency: 1, isCancelled: () => cancelled });

        await files[0].read();
        await expect(files[1].read()).rejects.toBeInstanceOf(BackupCancelled);
    });
});
