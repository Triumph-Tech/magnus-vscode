/**
 * Reading one backed-up item from the server, as the files `runBackup` takes.
 *
 * Everything here follows the descriptors the server sends, as cloud mode
 * does: a folder's children come from its own `uri`, and a file's content is
 * read from the address its `uri` gives. No endpoint path is built by hand.
 * The calls to the server are passed in, so all of it runs in tests.
 *
 * The volume filter (`contentFilter.ts`) narrows what is read. Rock exposes
 * every block setting, page wrapper and app setting as its own file, which is
 * over a thousand files for a 50 page mobile app, most of them never edited.
 * A backup keeps page metadata and block content bodies (plus app styles and
 * layouts), so it holds what people actually change, at a fraction of the
 * requests.
 */

import { mapWithConcurrency } from "../../asyncUtils";
import { shouldSkipDescriptor } from "../../contentFilter";
import {
    isAISkillsCollectionNodeUri,
    isAppleTvAppNodeUri,
    isLavaApplicationNodeUri,
    isMobileAppNodeUri,
    isPersistedDatasetsCollectionNodeUri,
    isShortcodesCollectionNodeUri,
    isThemeNodeUri
} from "../rootUris";
import { contentUrlForItem, fileNameForContentUrl } from "../itemUris";
import { normalizeSha256 } from "./backupManifest";
import { compareText, scopePrefix } from "./backupPaths";
import type { ICommitUnits } from "./commitMessages";
import type { IBackupSourceFile } from "./runBackup";

/** Folder listings run in parallel during a walk. Listings carry no file content. */
export const WALK_CONCURRENCY = 8;
/** File contents read from the server at the same time. */
export const READ_CONCURRENCY = 4;
/** How deep `locateRoot` searches for an item that was renamed. */
const LOCATE_MAX_DEPTH = 4;

/** A minimal descriptor: the fields this module reads. */
export type BackupDescriptor = Pick<IItemDescriptor, "displayName" | "uri" | "isFolder" | "disableOpenFile"> & {
    parentUri?: string | null;
    /** sha256 of the content, when a bulk listing asked for hashes and the server knew it. */
    hash?: string | null;
};

/** One file to back up, before its content is read. */
export interface IBackupSourceEntry {
    /** Display names from the level below the server down to the file. */
    displaySegments: string[];
    /** The content's real file name, for its extension. */
    fileName: string;
    contentUrl: string;
    /** sha256 the server reported for the content. Absent means not known. */
    sha256?: string;
}

/** Lists a folder's children by the folder's descriptor URI; undefined is the top of the tree. */
export type FetchChildren = (uri: string | undefined) => Promise<BackupDescriptor[]>;

/**
 * Whether a tree item can be backed up as a whole. These are the item shapes
 * whose subtree is known to list cleanly: mobile apps, Apple TV apps, themes,
 * Lava applications, and the Lava Shortcodes, AI Skills and Persisted Datasets
 * collections. Never a server, Server Filesystem or websites.
 */
export function isBackupRootUri(uri: string | null | undefined): boolean {
    return isMobileAppNodeUri(uri)
        || isAppleTvAppNodeUri(uri)
        || isThemeNodeUri(uri)
        || isLavaApplicationNodeUri(uri)
        || isShortcodesCollectionNodeUri(uri)
        || isAISkillsCollectionNodeUri(uri)
        || isPersistedDatasetsCollectionNodeUri(uri);
}

/** Whether a file descriptor belongs in a backup: it has content, can be opened, and passes the volume filter. */
export function shouldBackUpFile(descriptor: BackupDescriptor): boolean {
    return !descriptor.isFolder
        && typeof descriptor.uri === "string"
        && descriptor.uri !== ""
        && descriptor.disableOpenFile !== true
        && !shouldSkipDescriptor(descriptor);
}

/** Whether a folder is walked: it has a URI and the volume filter keeps it. */
function shouldWalkFolder(descriptor: BackupDescriptor): boolean {
    return descriptor.isFolder && typeof descriptor.uri === "string" && descriptor.uri !== "" && !shouldSkipDescriptor(descriptor);
}

export function sourceEntryFor(serverUrl: string, parentSegments: readonly string[], descriptor: BackupDescriptor): IBackupSourceEntry {
    const contentUrl = contentUrlForItem(serverUrl, descriptor.uri ?? "");
    const entry: IBackupSourceEntry = { displaySegments: [...parentSegments, descriptor.displayName], fileName: fileNameForContentUrl(contentUrl), contentUrl };
    const sha256 = normalizeSha256(descriptor.hash);

    if (sha256 !== undefined) {
        entry.sha256 = sha256;
    }
    return entry;
}

function byPath(a: IBackupSourceEntry, b: IBackupSourceEntry): number {
    return compareText(a.displaySegments.join("\n"), b.displaySegments.join("\n")) || compareText(a.contentUrl, b.contentUrl);
}

/**
 * The files of a bulk listing (`GetFlatTree`), which leaves out the root
 * itself and links each item to its parent by `parentUri`. Items at the top
 * carry no parent, or the root's own URI. A folder the filter drops takes its
 * whole subtree with it, and anything not reachable from the root is ignored.
 */
export function entriesFromFlatTree(serverUrl: string, rootSegments: readonly string[], rootUri: string | null, items: readonly BackupDescriptor[]): IBackupSourceEntry[] {
    const byParent = new Map<string, BackupDescriptor[]>();

    for (const item of items) {
        const parent = !item.parentUri || item.parentUri === rootUri ? "" : item.parentUri;
        const list = byParent.get(parent) ?? [];

        list.push(item);
        byParent.set(parent, list);
    }

    const entries: IBackupSourceEntry[] = [];
    const visited = new Set<string>();
    const visit = (parent: string, segments: readonly string[]): void => {
        for (const item of byParent.get(parent) ?? []) {
            if (item.isFolder) {
                if (shouldWalkFolder(item) && !visited.has(item.uri!)) {
                    visited.add(item.uri!);
                    visit(item.uri!, [...segments, item.displayName]);
                }
            }
            else if (shouldBackUpFile(item)) {
                entries.push(sourceEntryFor(serverUrl, segments, item));
            }
        }
    };

    visit("", rootSegments);

    return entries.sort(byPath);
}

/**
 * The files under a root, listed level by level from each folder's own
 * descriptor, as the Servers list does. Used when the bulk listing is not
 * available or not complete. A listing that fails stops the walk, so a
 * partial list is never backed up.
 */
export async function walkSubtree(
    fetchChildren: FetchChildren,
    serverUrl: string,
    rootSegments: readonly string[],
    rootUri: string,
    options: { concurrency?: number; onFolder?: (listed: number) => void; isCancelled?: () => boolean } = {}
): Promise<IBackupSourceEntry[]> {
    const entries: IBackupSourceEntry[] = [];
    const visited = new Set<string>([rootUri]);
    let listed = 0;

    const walk = async (uri: string, segments: readonly string[]): Promise<void> => {
        if (options.isCancelled?.()) {
            throw new BackupCancelled();
        }

        const children = await fetchChildren(uri);
        const folders: { uri: string; segments: string[] }[] = [];

        options.onFolder?.(++listed);

        for (const child of children) {
            if (child.isFolder) {
                if (shouldWalkFolder(child) && !visited.has(child.uri!)) {
                    visited.add(child.uri!);
                    folders.push({ uri: child.uri!, segments: [...segments, child.displayName] });
                }
            }
            else if (shouldBackUpFile(child)) {
                entries.push(sourceEntryFor(serverUrl, segments, child));
            }
        }

        await mapWithConcurrency(folders, options.concurrency ?? WALK_CONCURRENCY, folder => walk(folder.uri, folder.segments));
    };

    await walk(rootUri, rootSegments);

    return entries.sort(byPath);
}

/** What the bulk listing gave: its items and whether the server says they are all of them. */
export type FlatListing = { items: readonly BackupDescriptor[]; complete: boolean } | null;

/**
 * The files under one root, and how they were listed. The bulk listing (asked
 * with hashes, so unchanged files need not be read) is used only when the
 * server says it is complete: a backup removes files the server no longer
 * has, so a short list would remove real files. Missing, incomplete or
 * failing, it gives way to the level by level walk, which lists everything or
 * fails, and carries no hashes, so every file it lists is read.
 */
export async function listRootFiles(
    getFlatListing: () => Promise<FlatListing>,
    fetchChildren: FetchChildren,
    serverUrl: string,
    rootSegments: readonly string[],
    rootUri: string,
    options: { onFolder?: (listed: number) => void; isCancelled?: () => boolean; onBulkFailed?: (error: unknown) => void } = {}
): Promise<{ entries: IBackupSourceEntry[]; via: "bulk" | "walk" }> {
    try {
        const flat = await getFlatListing();

        if (flat && flat.complete === true) {
            return { entries: entriesFromFlatTree(serverUrl, rootSegments, rootUri, flat.items), via: "bulk" };
        }
    }
    catch (error) {
        options.onBulkFailed?.(error);
    }

    return { entries: await walkSubtree(fetchChildren, serverUrl, rootSegments, rootUri, options), via: "walk" };
}

function matchChild(children: readonly BackupDescriptor[], name: string): BackupDescriptor | undefined {
    return children.find(c => c.displayName === name) ?? children.find(c => c.displayName.toLowerCase() === name.toLowerCase());
}

/**
 * Find a set-up item on the server again: by its display names first, level
 * by level from the top of the tree, and then, if it was renamed, by its
 * descriptor URI within the first few levels. Null when it is gone.
 */
export async function locateRoot(
    fetchChildren: FetchChildren,
    root: { displaySegments: readonly string[]; uri: string | null }
): Promise<{ descriptor: BackupDescriptor; displaySegments: string[] } | null> {
    let children = await fetchChildren(undefined);
    let found: BackupDescriptor | undefined;

    for (let i = 0; i < root.displaySegments.length; i++) {
        found = matchChild(children, root.displaySegments[i]);

        if (!found) {
            break;
        }
        if (i < root.displaySegments.length - 1) {
            if (!found.isFolder || !found.uri) {
                found = undefined;
                break;
            }
            children = await fetchChildren(found.uri);
        }
    }

    const byName = found && found.isFolder && found.uri ? { descriptor: found, displaySegments: [...root.displaySegments] } : null;

    if (byName && (root.uri === null || byName.descriptor.uri === root.uri)) {
        return byName;
    }

    if (root.uri === null) {
        return null;
    }

    // Renamed, or a different item now has the old name: look for the URI,
    // and keep the item with the old name if the URI is not found.
    return await findByUri(fetchChildren, root.uri) ?? byName;
}

async function findByUri(fetchChildren: FetchChildren, uri: string): Promise<{ descriptor: BackupDescriptor; displaySegments: string[] } | null> {
    let frontier: { uri: string | undefined; segments: string[] }[] = [{ uri: undefined, segments: [] }];
    const visited = new Set<string>();

    for (let depth = 0; depth < LOCATE_MAX_DEPTH && frontier.length > 0; depth++) {
        const next: typeof frontier = [];

        for (const parent of frontier) {
            let level: BackupDescriptor[];

            try {
                level = await fetchChildren(parent.uri);
            }
            catch {
                continue;
            }

            for (const child of level) {
                if (!child.uri || visited.has(child.uri)) {
                    continue;
                }
                visited.add(child.uri);

                const segments = [...parent.segments, child.displayName];

                if (child.uri === uri && child.isFolder) {
                    return { descriptor: child, displaySegments: segments };
                }
                if (child.isFolder) {
                    next.push({ uri: child.uri, segments });
                }
            }
        }

        frontier = next;
    }

    return null;
}

/**
 * How to count pages in the developer commit subject. A page is the folder
 * that holds a page metadata file (`/page-metadata/` in its content URL);
 * every file below it, including its blocks, counts toward that page, and a
 * child page counts on its own. Undefined when the files hold no page.
 */
export function pageUnits(entries: readonly IBackupSourceEntry[]): ICommitUnits | undefined {
    const folders = new Set<string>();

    for (const entry of entries) {
        if (/\/page-metadata\//i.test(entry.contentUrl) && entry.displaySegments.length > 1) {
            folders.add(scopePrefix(entry.displaySegments.slice(0, -1)).toLowerCase());
        }
    }

    if (folders.size === 0) {
        return undefined;
    }

    // Longest first, so a child page wins over the page around it.
    const ordered = [...folders].sort((a, b) => b.length - a.length);

    return {
        singular: "page",
        plural: "pages",
        keyOf(path: string): string | null {
            const lower = path.toLowerCase();

            return ordered.find(folder => lower.startsWith(`${folder}/`)) ?? null;
        }
    };
}

/** The backup was stopped by the person before anything was committed. */
export class BackupCancelled extends Error {
    public constructor() {
        super("The backup was cancelled. Nothing was changed in the repository.");
        this.name = "BackupCancelled";
    }
}

/** One file could not be read from the server, so the backup stopped. */
export class BackupReadError extends Error {
    public readonly displayPath: string;

    public constructor(displayPath: string, cause: unknown) {
        const reason = cause instanceof Error ? cause.message : String(cause);

        super(`Magnus could not read ${displayPath} from the server (${reason.replace(/\.$/, "")}). The backup stopped and nothing was changed in the repository.`);
        this.name = "BackupReadError";
        this.displayPath = displayPath;
    }
}

/**
 * The entries as files for `runBackup`. Nothing is read until `runBackup`
 * asks for a file, and it asks only for the files it could not prove
 * unchanged from their fingerprints. Reads asked for are queued and run at
 * most `concurrency` at a time, in the order asked. After a read fails or the
 * run is cancelled no new read starts, and the failure surfaces, naming the
 * file, when `runBackup` awaits it.
 */
export function queuedReads(
    entries: readonly IBackupSourceEntry[],
    read: (contentUrl: string) => Promise<Uint8Array>,
    options: { concurrency?: number; isCancelled?: () => boolean } = {}
): IBackupSourceFile[] {
    const limit = Math.max(1, options.concurrency ?? READ_CONCURRENCY);
    const waiting: (() => Promise<void>)[] = [];
    let active = 0;
    let stopped = false;

    const pump = (): void => {
        while (active < limit && waiting.length > 0) {
            const next = waiting.shift()!;

            active++;
            void next().finally(() => {
                active--;
                pump();
            });
        }
    };

    const enqueue = (entry: IBackupSourceEntry): Promise<Uint8Array> => {
        const result = new Promise<Uint8Array>((resolve, reject) => {
            waiting.push(async () => {
                if (stopped || options.isCancelled?.()) {
                    const cancelled = options.isCancelled?.() === true;

                    stopped = true;
                    reject(cancelled ? new BackupCancelled() : new BackupReadError(entry.displaySegments.join(" / "), "an earlier file failed"));
                    return;
                }

                try {
                    resolve(await read(entry.contentUrl));
                }
                catch (error) {
                    stopped = true;
                    reject(new BackupReadError(entry.displaySegments.join(" / "), error));
                }
            });
        });

        // Not every result is awaited when the run stops early.
        result.catch(() => undefined);
        pump();
        return result;
    };

    return entries.map(entry => {
        let pending: Promise<Uint8Array> | undefined;
        const file: IBackupSourceFile = {
            displaySegments: entry.displaySegments,
            fileName: entry.fileName,
            contentUrl: entry.contentUrl,
            read: (): Promise<Uint8Array> => {
                pending ??= enqueue(entry);
                return pending;
            }
        };

        if (entry.sha256 !== undefined) {
            file.sha256 = entry.sha256;
        }
        return file;
    });
}
