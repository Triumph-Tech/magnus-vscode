import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { PendingStore } from "../core/pendingStore";
import {
    capLocations, contentKey, LocationMemory, locationKey, lookupLocation, mergeLocations, parseLocations, RESEEN_AFTER_MS,
    serializeLocations, ServerLocations
} from "../core/treeLocations";

const SERVER = "https://rock.example.org";
const URL_A = `${SERVER}/api/TriumphTech/Magnus/FileContent/block-handler/9391/content.lava`;
const URL_B = `${SERVER}/api/TriumphTech/Magnus/FileContent/block-handler/9392/content.lava`;
const PLACE_A = "/Mobile Apps/Sandbox - Jay/App - Jays Junkyard/Blocks/[Main] Content - Content/Content";
const NOW = Date.parse("2026-12-04T12:00:00.000Z");

describe("location keys", () => {
    it("treats the same address alike whatever the case of the host or the escaping", () => {
        expect(contentKey("HTTPS://Rock.Example.org/api/TriumphTech/Magnus/a%20b?x=1")).toBe("https://rock.example.org/api/TriumphTech/Magnus/a b?x=1");
        expect(locationKey("rock.example.org/", URL_A)).toBe(locationKey(SERVER, URL_A.replace("rock.example.org", "ROCK.example.org")));
    });

    it("keeps the path's own letter case, since server paths may depend on it", () => {
        expect(contentKey(`${SERVER}/A`)).not.toBe(contentKey(`${SERVER}/a`));
    });
});

describe("mergeLocations and lookupLocation", () => {
    it("remembers a file's place and finds it again by server and content URL", () => {
        const memory: LocationMemory = new Map();
        const result = mergeLocations(memory, [{ serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE_A }], NOW);

        expect([...result.changedServers]).toEqual([SERVER]);
        expect([...result.newlyKnown]).toEqual([locationKey(SERVER, URL_A)]);
        expect(lookupLocation(memory, "HTTPS://ROCK.EXAMPLE.ORG", URL_A)).toBe(PLACE_A);
        expect(lookupLocation(memory, SERVER, URL_B)).toBeNull();
        expect(lookupLocation(memory, "https://other.example.org", URL_A)).toBeNull();
    });

    it("changes nothing when the same files are seen again soon, so nothing is written", () => {
        const memory: LocationMemory = new Map();

        mergeLocations(memory, [{ serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE_A }], NOW);
        const again = mergeLocations(memory, [{ serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE_A }], NOW + 60_000);

        expect(again.changedServers.size).toBe(0);
        expect(again.newlyKnown.size).toBe(0);
    });

    it("notes a file seen again after a day, so recent files survive the size cap", () => {
        const memory: LocationMemory = new Map();

        mergeLocations(memory, [{ serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE_A }], NOW);
        const later = mergeLocations(memory, [{ serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE_A }], NOW + RESEEN_AFTER_MS);

        expect([...later.changedServers]).toEqual([SERVER]);
        expect(later.newlyKnown.size).toBe(0);
        expect(memory.get(SERVER)?.get(contentKey(URL_A))?.seenAt).toBe(NOW + RESEEN_AFTER_MS);
    });

    it("takes the new place of a file that was renamed or moved", () => {
        const memory: LocationMemory = new Map();

        mergeLocations(memory, [{ serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE_A }], NOW);
        const moved = mergeLocations(memory, [{ serverUrl: SERVER, contentUrl: URL_A, displayPath: "/Mobile Apps/Other/Content" }], NOW + 1);

        expect(moved.newlyKnown.size).toBe(1);
        expect(lookupLocation(memory, SERVER, URL_A)).toBe("/Mobile Apps/Other/Content");
    });

    it("ignores entries with no place or no address", () => {
        const memory: LocationMemory = new Map();
        const result = mergeLocations(memory, [
            { serverUrl: SERVER, contentUrl: URL_A, displayPath: "" },
            { serverUrl: SERVER, contentUrl: "", displayPath: PLACE_A }
        ], NOW);

        expect(result.changedServers.size).toBe(0);
        expect(lookupLocation(memory, SERVER, URL_A)).toBeNull();
    });

    it("keeps only the most recently seen places of a server", () => {
        const memory: LocationMemory = new Map();
        const learned = Array.from({ length: 5 }, (_, index) => ({ serverUrl: SERVER, contentUrl: `${SERVER}/api/TriumphTech/Magnus/f/${index}`, displayPath: `/App/${index}` }));

        learned.forEach((each, index) => mergeLocations(memory, [each], NOW + index, 3));

        expect(memory.get(SERVER)?.size).toBe(3);
        expect(lookupLocation(memory, SERVER, learned[0].contentUrl)).toBeNull();
        expect(lookupLocation(memory, SERVER, learned[1].contentUrl)).toBeNull();
        expect(lookupLocation(memory, SERVER, learned[4].contentUrl)).toBe("/App/4");
    });
});

describe("capLocations", () => {
    it("returns the same map when it is under the cap", () => {
        const places: ServerLocations = new Map([["a", { displayPath: "/A", seenAt: 1 }]]);

        expect(capLocations(places, 2)).toBe(places);
    });
});

describe("the stored form", () => {
    it("reads back what it wrote", () => {
        const places: ServerLocations = new Map([
            [contentKey(URL_A), { displayPath: PLACE_A, seenAt: NOW }],
            [contentKey(URL_B), { displayPath: "/Mobile Apps/B", seenAt: NOW - 1 }]
        ]);
        const parsed = parseLocations(serializeLocations("Rock.Example.org", places));

        expect(parsed?.serverUrl).toBe(SERVER);
        expect(parsed?.locations).toEqual(places);
    });

    it("gives nothing for a damaged file or one from another version, rather than failing", () => {
        expect(parseLocations("not json")).toBeNull();
        expect(parseLocations(JSON.stringify({ version: 2, serverUrl: SERVER, entries: [] }))).toBeNull();
        expect(parseLocations(JSON.stringify({ version: 1, entries: [] }))).toBeNull();
    });

    it("skips damaged entries and keeps the good ones", () => {
        const parsed = parseLocations(JSON.stringify({
            version: 1,
            serverUrl: SERVER,
            entries: [["k1", PLACE_A, NOW], ["k2", "", NOW], ["k3", 5, NOW], "junk", ["k4", "/B", "soon"]]
        }));

        expect([...(parsed?.locations.keys() ?? [])]).toEqual(["k1"]);
    });
});

describe("the store", () => {
    it("keeps one small file per server and reads every server back", async () => {
        const work = mkdtempSync(join(tmpdir(), "magnus-locations-"));

        try {
            const store = new PendingStore(work);
            const memory: LocationMemory = new Map();

            mergeLocations(memory, [
                { serverUrl: SERVER, contentUrl: URL_A, displayPath: PLACE_A },
                { serverUrl: "http://other.example.org:8080", contentUrl: "http://other.example.org:8080/api/TriumphTech/Magnus/x", displayPath: "/Themes/x" }
            ], NOW);

            for (const [server, places] of memory) {
                await store.saveLocations(server, places);
            }

            expect(readdirSync(join(work, "locations")).sort()).toEqual(["http_other.example.org_8080.json", "https_rock.example.org.json"]);

            const read = await store.readLocations();

            expect(lookupLocation(read, SERVER, URL_A)).toBe(PLACE_A);
            expect(lookupLocation(read, "http://other.example.org:8080", "http://other.example.org:8080/api/TriumphTech/Magnus/x")).toBe("/Themes/x");
        }
        finally {
            rmSync(work, { recursive: true, force: true });
        }
    });
});
