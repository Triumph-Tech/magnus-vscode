/**
 * Where pending changes sit, as pure functions.
 *
 * A pending change knows its server and its display path, the names a person
 * sees in the Servers list, such as
 * `/Mobile Apps/Sandbox - Jay/App - Jays Junkyard/Blocks/Content`. Server URIs
 * are opaque and are not guaranteed to nest, so everything here works from
 * those names alone: which row of the Servers list shows each change's mark,
 * how the Pending list groups and labels its rows, and how to walk down the
 * Servers list to one file. Nothing here imports `vscode`.
 *
 * A pending change can also have no known place yet: it was saved from an
 * editor tab whose file the Servers list had not shown on this computer. Such
 * a change is never shown under an internal address; it sits directly under
 * its server until its place is learned and the record is repaired.
 */

import { fileNameForContentUrl, resourcePathForItem } from "./itemUris";

/** The separator between names in a Pending row's label. */
export const LABEL_SEPARATOR = " › ";

/** The names in a display path, without empty parts. Names are not trimmed. */
export function pathNames(displayPath: string): string[] {
    return displayPath.split("/").filter(part => part !== "");
}

/** A display path written the one way this module compares them: `/a/b`, or `/` for the server itself. */
export function tidyPath(displayPath: string): string {
    return `/${pathNames(displayPath).join("/")}`;
}

/** The key that names one tree node: its server and its display path. */
export function placeKey(serverUrl: string, displayPath: string): string {
    return `${serverUrl}\n${tidyPath(displayPath)}`;
}

/**
 * The display paths of every node above a file, from the server (`/`) down,
 * not including the file itself.
 *
 * A name can itself contain a slash. Splitting on every slash then yields a
 * few extra paths that name no real node, which is harmless, and never misses
 * a real ancestor, because every real ancestor path ends at a slash.
 */
export function ancestorPaths(displayPath: string): string[] {
    const names = pathNames(displayPath);
    const paths: string[] = [];

    for (let count = 0; count < names.length; count++) {
        paths.push(`/${names.slice(0, count).join("/")}`);
    }

    return paths;
}

/** The tooltip for a row whose dot stands for pending changes below it. */
export function pendingInsideTooltip(count: number): string {
    return count === 1 ? "1 pending change inside" : `${count} pending changes inside`;
}

/** The largest number a two character FileDecoration badge can show. */
const BADGE_MAX = 99;

/**
 * The badge on a server's row: the number of pending changes on it. A badge
 * holds at most two characters, so anything above 99 shows as 99 and the
 * tooltip gives the real number. Undefined when nothing is pending.
 */
export function serverBadge(count: number): { badge: string; tooltip: string } | undefined {
    if (count <= 0) {
        return undefined;
    }

    return {
        badge: String(Math.min(count, BADGE_MAX)),
        tooltip: count === 1 ? "1 pending change on this server" : `${count} pending changes on this server`
    };
}

// #region Marks in the Servers list

/** A pending change as the Servers list marks see it. A null path means its place is not known yet. */
export type MarkInput = {
    /** The server, already normalized. */
    serverUrl: string;
    displayPath: string | null;
};

/**
 * What the Servers list has loaded, keyed by `placeKey`: true for a row that
 * is expanded, false for one that is loaded but collapsed. A place that is
 * missing has not been loaded, or names no real row.
 */
export type RowStates = ReadonlyMap<string, boolean>;

export type MarkPlan = {
    /** How many pending changes wait on each server, keyed by normalized server URL. */
    serverCounts: Map<string, number>;
    /** The rows below a server that carry a dot, keyed by `placeKey`, with how many changes each stands for. */
    dots: Map<string, number>;
};

/**
 * Where each pending change shows its one mark in the Servers list, below
 * the server row (which always shows its own count).
 *
 * Walking down from the server, the mark goes on the first loaded row that
 * is collapsed: that is the deepest row of the change's path a person can
 * see. When every row on the way is expanded, the file's own row is in view
 * and shows its own mark, so no dot is needed. When the server itself is
 * collapsed nothing below it is in view, so there is no dot.
 *
 * Paths that are not loaded are passed over: a name containing a slash makes
 * `ancestorPaths` list a few paths that name no real row. If the walk ends
 * without finding the file's row (it was renamed or moved on the server), the
 * dot goes on the deepest expanded row instead, so the change is never left
 * without a mark. A change whose place is not known counts toward its
 * server only.
 */
export function planPendingMarks(records: MarkInput[], rows: RowStates): MarkPlan {
    const serverCounts = new Map<string, number>();
    const dots = new Map<string, number>();
    const addDot = (key: string): void => {
        dots.set(key, (dots.get(key) ?? 0) + 1);
    };

    for (const record of records) {
        serverCounts.set(record.serverUrl, (serverCounts.get(record.serverUrl) ?? 0) + 1);

        if (record.displayPath === null || rows.get(placeKey(record.serverUrl, "/")) !== true) {
            continue;
        }

        const below = ancestorPaths(record.displayPath).slice(1).map(path => placeKey(record.serverUrl, path));
        let deepestExpanded: string | undefined;
        let marked = false;

        for (const key of below) {
            const state = rows.get(key);

            if (state === false) {
                addDot(key);
                marked = true;
                break;
            }
            if (state === true) {
                deepestExpanded = key;
            }
        }

        if (!marked && !rows.has(placeKey(record.serverUrl, record.displayPath)) && deepestExpanded) {
            addDot(deepestExpanded);
        }
    }

    return { serverCounts, dots };
}

// #endregion

// #region The Pending list

export type PendingRow<T> = {
    item: T;
    label: string;
    /** True when the change's place in the Servers list is not known yet. */
    placeUnknown?: boolean;
};

export type PendingGroup<T> = {
    /** The group's own display path, such as `/Mobile Apps/Sandbox - Jay/App - Jays Junkyard`. */
    key: string;
    /** Such as "Sandbox - Jay › App - Jays Junkyard". */
    label: string;
    rows: PendingRow<T>[];
};

/** Folders that only hold the next level, named right after an app and page, and add nothing to a row's label. */
const STRUCTURAL_FOLDERS = new Set(["Blocks", "Pages", "Zones"]);

/**
 * Where one change sits in the Pending list: the group it belongs to, if
 * any, and the words on its own row.
 *
 * A display path such as
 * `/Mobile Apps/Sandbox - Jay/App - Jays Junkyard/Blocks/[Main] Content - Content/Content`
 * drops its first name (the kind of thing, such as Mobile Apps), groups by
 * the next two (the app and the page, "Sandbox - Jay › App - Jays Junkyard"),
 * passes over a "Blocks", "Pages" or "Zones" folder right after them, and
 * labels the row with the rest ("[Main] Content - Content › Content"). The
 * sidebar cuts long labels from the right, so short labels keep the file
 * name in view. A path with fewer than four names has no group and is
 * labelled with all its names.
 */
export function pendingRowPlace(displayPath: string): { group?: { key: string; label: string }; label: string } {
    const names = pathNames(displayPath);

    if (names.length < 4) {
        return { label: names.join(LABEL_SEPARATOR) || displayPath };
    }

    const groupNames = names.slice(1, 3);
    let rest = names.slice(3);

    if (rest.length > 1 && STRUCTURAL_FOLDERS.has(rest[0])) {
        rest = rest.slice(1);
    }

    return {
        group: { key: `/${names.slice(0, 3).join("/")}`, label: groupNames.join(LABEL_SEPARATOR) },
        label: rest.join(LABEL_SEPARATOR)
    };
}

/**
 * Group one server's pending changes as `pendingRowPlace` describes. Changes
 * whose path is too short for a group come back in `loose`. Groups and rows
 * are sorted by their words.
 */
export function groupPending<T extends { displayPath: string }>(items: T[]): { groups: PendingGroup<T>[]; loose: PendingRow<T>[] } {
    const groups = new Map<string, PendingGroup<T>>();
    const loose: PendingRow<T>[] = [];

    for (const item of items) {
        const place = pendingRowPlace(item.displayPath);

        if (!place.group) {
            loose.push({ item, label: place.label });
            continue;
        }

        let group = groups.get(place.group.key);

        if (!group) {
            group = { ...place.group, rows: [] };
            groups.set(place.group.key, group);
        }

        group.rows.push({ item, label: place.label });
    }

    const byLabel = (a: { label: string }, b: { label: string }): number => a.label.localeCompare(b.label);
    const sorted = [...groups.values()].sort(byLabel);

    for (const group of sorted) {
        group.rows.sort(byLabel);
    }

    return { groups: sorted, loose: loose.sort(byLabel) };
}

/**
 * Arrange one server's pending changes for the Pending list. Changes with a
 * known place are grouped as `groupPending` does. A change whose place is not
 * known yet sits directly under the server, labelled with its file name only.
 */
export function arrangePending<T extends LocatedRecord>(items: T[]): { groups: PendingGroup<T>[]; loose: PendingRow<T>[] } {
    const { groups, loose } = groupPending(items.filter(hasKnownPlace));
    const unknown = items
        .filter(item => !hasKnownPlace(item))
        .map((item): PendingRow<T> => ({ item, label: fileNameForContentUrl(item.contentUrl), placeUnknown: true }));

    return { groups, loose: [...loose, ...unknown].sort((a, b) => a.label.localeCompare(b.label)) };
}

// #endregion

// #region Known and unknown places

/** What this section needs to know about a pending change. */
export type LocatedRecord = {
    contentUrl: string;
    displayPath: string;
    /** False when `displayPath` is not a place in the Servers list. Absent means known. */
    displayPathKnown?: boolean;
};

/**
 * The path an older version of Magnus stored when it did not know a file's
 * place: the file's address on the server, without the Magnus API prefix,
 * such as `/FileContent/block-handler/9391/content.lava`.
 */
export function addressPath(contentUrl: string): string {
    const withoutOrigin = contentUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "");
    const path = resourcePathForItem(withoutOrigin.split(/[?#]/)[0]);

    try {
        return decodeURIComponent(path);
    }
    catch {
        return path;
    }
}

/**
 * Whether a record's display path is a real place in the Servers list. It is
 * not when the record says so, or when its first name is the first part of
 * the file's own address, which is what older versions stored by mistake.
 */
export function hasKnownPlace(record: LocatedRecord): boolean {
    if (record.displayPathKnown === false) {
        return false;
    }

    const names = pathNames(record.displayPath);
    const address = pathNames(addressPath(record.contentUrl));

    if (names.length === 0) {
        return false;
    }

    return address.length === 0 || names[0] !== address[0];
}

/** The place to show for a change: its display path when known, otherwise just its file name. */
export function shownPlace(record: LocatedRecord): string {
    return hasKnownPlace(record) ? record.displayPath : fileNameForContentUrl(record.contentUrl);
}

export type PlaceChoice = { displayPath: string; displayPathKnown: boolean };

/**
 * The display path to store when a save is held: the place the tree knows
 * right now, then the place remembered from an earlier session, and only
 * then the file name, marked as not a place.
 */
export function choosePlace(contentUrl: string, live: string | null, remembered: string | null): PlaceChoice {
    for (const candidate of [live, remembered]) {
        if (candidate && hasKnownPlace({ contentUrl, displayPath: candidate })) {
            return { displayPath: candidate, displayPathKnown: true };
        }
    }

    return { displayPath: fileNameForContentUrl(contentUrl), displayPathKnown: false };
}

/**
 * The repaired record, when a record's place is unknown and a real place for
 * its file is now known. Everything else in the record is kept as it was.
 * Null when there is nothing to repair.
 */
export function planPlaceRepair<T extends LocatedRecord>(record: T, found: string | null): T | null {
    if (hasKnownPlace(record) || !found || !hasKnownPlace({ contentUrl: record.contentUrl, displayPath: found })) {
        return null;
    }

    const repaired: T = { ...record, displayPath: found };

    delete repaired.displayPathKnown;

    return repaired;
}

/** The message when a person asks to see a change whose place is not known yet. */
export function unknownPlaceMessage(fileName: string): string {
    return `Magnus does not know yet where ${fileName} sits in the Servers list. Open the Servers list down to the file once, and Magnus will remember it.`;
}

// #endregion

// #region Walking down the Servers list

/**
 * Find the child that the next names of a path point at. Usually that is one
 * name, but a child whose own name contains a slash takes several, so longer
 * matches are tried first. An exact match beats one that differs only in
 * letter case. Returns the child's index and how many names it used, or null.
 */
export function matchNextChild(childNames: string[], remaining: string[]): { index: number; used: number } | null {
    for (const compare of [(a: string, b: string) => a === b, (a: string, b: string) => a.toLowerCase() === b.toLowerCase()]) {
        for (let used = remaining.length; used >= 1; used--) {
            const wanted = remaining.slice(0, used).join("/");
            const index = childNames.findIndex(name => compare(name, wanted));

            if (index !== -1) {
                return { index, used };
            }
        }
    }

    return null;
}

/** The message when a walk down the Servers list cannot find a name. */
export function notFoundInServersMessage(name: string): string {
    return `Magnus could not find ${name} in the Servers list. It may have been renamed or removed on the server.`;
}

// #endregion
