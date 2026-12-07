/**
 * Where files sit in the Servers list, remembered between sessions.
 *
 * A pending change needs its file's place in the Servers list by display
 * names. The tree only knows that for nodes it has loaded in this window, so
 * a file saved from a tab that VS Code restored after a reload would have no
 * place. Each time the tree loads file nodes, their places are noted here and
 * kept in a small file per server on this computer.
 *
 * Everything here is pure: building keys, merging what the tree learned,
 * keeping only the most recent entries, looking a file up, and reading and
 * writing the stored form. Nothing here imports `vscode` or touches disk.
 */

import { normalizeServer } from "./itemUris";

export const LOCATION_FILE_VERSION = 1;

/** How many places are kept per server. The oldest seen are dropped first. */
export const MAX_LOCATIONS_PER_SERVER = 5000;

/**
 * A place seen again is only written again once it is this old, so expanding
 * the same folders over and over does not write to disk each time.
 */
export const RESEEN_AFTER_MS = 24 * 60 * 60 * 1000;

/** One file the tree has shown. */
export type LearnedLocation = {
    serverUrl: string;
    /** The web URL that reads and writes the file. */
    contentUrl: string;
    /** Its place in the Servers list by display names, such as `/Mobile Apps/My App/Home.xaml`. */
    displayPath: string;
};

export type StoredLocation = {
    displayPath: string;
    /** When the tree last showed it, in milliseconds since 1970. */
    seenAt: number;
};

/** One server's remembered places, keyed by `contentKey`. */
export type ServerLocations = Map<string, StoredLocation>;

/** Every server's remembered places, keyed by the normalized server URL. */
export type LocationMemory = Map<string, ServerLocations>;

function safeDecode(text: string): string {
    try {
        return decodeURIComponent(text);
    }
    catch {
        return text;
    }
}

/**
 * A content URL written the one way places are compared: scheme and host in
 * lower case, and the rest without percent escapes, since the same address can
 * reach here encoded or not.
 */
export function contentKey(contentUrl: string): string {
    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(contentUrl.trim());

    if (!match) {
        return safeDecode(contentUrl.trim());
    }

    return `${match[1].toLowerCase()}://${match[2].toLowerCase()}${safeDecode(match[3])}`;
}

/** The key that names one file: its server and its content URL. */
export function locationKey(serverUrl: string, contentUrl: string): string {
    return `${normalizeServer(serverUrl)}\n${contentKey(contentUrl)}`;
}

/** The remembered place of a file, or null when the tree has never shown it on this computer. */
export function lookupLocation(memory: LocationMemory, serverUrl: string, contentUrl: string): string | null {
    return memory.get(normalizeServer(serverUrl))?.get(contentKey(contentUrl))?.displayPath ?? null;
}

/** Keep only the most recently seen places of one server. */
export function capLocations(locations: ServerLocations, max: number = MAX_LOCATIONS_PER_SERVER): ServerLocations {
    if (locations.size <= max) {
        return locations;
    }

    const newest = [...locations.entries()].sort((a, b) => b[1].seenAt - a[1].seenAt).slice(0, max);

    return new Map(newest);
}

export type MergeResult = {
    /** Servers whose remembered places changed and should be written. */
    changedServers: Set<string>;
    /** Keys, as `locationKey` builds them, of files that are new or whose place changed. */
    newlyKnown: Set<string>;
};

/**
 * Note what the tree just showed. Changes `memory` in place, which is what
 * keeps this cheap enough to run on every tree load.
 *
 * A server counts as changed when a file is new, its place changed, or it was
 * last noted more than `RESEEN_AFTER_MS` ago. Seeing the same files again
 * soon after changes nothing, so it causes no write.
 */
export function mergeLocations(
    memory: LocationMemory,
    learned: LearnedLocation[],
    now: number,
    max: number = MAX_LOCATIONS_PER_SERVER
): MergeResult {
    const changedServers = new Set<string>();
    const newlyKnown = new Set<string>();

    for (const each of learned) {
        if (!each.displayPath || !each.contentUrl) {
            continue;
        }

        const server = normalizeServer(each.serverUrl);
        const key = contentKey(each.contentUrl);
        let locations = memory.get(server);

        if (!locations) {
            locations = new Map();
            memory.set(server, locations);
        }

        const known = locations.get(key);

        if (known && known.displayPath === each.displayPath) {
            if (now - known.seenAt >= RESEEN_AFTER_MS) {
                known.seenAt = now;
                changedServers.add(server);
            }
            continue;
        }

        locations.set(key, { displayPath: each.displayPath, seenAt: now });
        changedServers.add(server);
        newlyKnown.add(`${server}\n${key}`);
    }

    for (const server of changedServers) {
        const locations = memory.get(server);

        if (locations && locations.size > max) {
            memory.set(server, capLocations(locations, max));
        }
    }

    return { changedServers, newlyKnown };
}

type LocationFile = {
    version: number;
    serverUrl: string;
    /** `[contentKey, displayPath, seenAt]`, newest first. Arrays keep the file small. */
    entries: [string, string, number][];
};

/** The stored form of one server's places. */
export function serializeLocations(serverUrl: string, locations: ServerLocations): string {
    const file: LocationFile = {
        version: LOCATION_FILE_VERSION,
        serverUrl: normalizeServer(serverUrl),
        entries: [...capLocations(locations).entries()]
            .sort((a, b) => b[1].seenAt - a[1].seenAt)
            .map(([key, value]) => [key, value.displayPath, value.seenAt])
    };

    return JSON.stringify(file);
}

/**
 * Read one server's stored places. A file that is damaged, from a newer
 * version, or for another server gives no places rather than an error: the
 * tree simply learns them again.
 */
export function parseLocations(json: string): { serverUrl: string; locations: ServerLocations } | null {
    let value: unknown;

    try {
        value = JSON.parse(json);
    }
    catch {
        return null;
    }

    if (!value || typeof value !== "object") {
        return null;
    }

    const file = value as Partial<LocationFile>;

    if (file.version !== LOCATION_FILE_VERSION || typeof file.serverUrl !== "string" || !Array.isArray(file.entries)) {
        return null;
    }

    const locations: ServerLocations = new Map();

    for (const entry of file.entries) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string" && entry[1] !== "" && typeof entry[2] === "number") {
            locations.set(entry[0], { displayPath: entry[1], seenAt: entry[2] });
        }
    }

    return { serverUrl: normalizeServer(file.serverUrl), locations: capLocations(locations) };
}
