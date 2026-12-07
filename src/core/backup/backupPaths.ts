/**
 * Where each server item lands in the repository.
 *
 * The backup mirrors the tree as Magnus shows it: every level is the item's
 * display name, and a file gets its display name plus the real file extension
 * of its content. Display names are free text on the server, so each segment
 * is made safe for Git and for Windows and macOS file systems:
 *
 * - `/ \ : * ? " < > |` and control characters become a single `-`. A run of
 *   them becomes one `-`, and none is added next to a `-` already there, so a
 *   name never gains a doubled hyphen ("Sandbox / Jay" stays "Sandbox - Jay").
 * - Trailing dots and spaces are trimmed (Windows drops them silently).
 * - An empty result, `.` or `..` becomes `_`.
 * - A `.git` segment becomes `_.git`, because Git refuses that name anywhere.
 * - A Windows device name (CON, PRN, AUX, NUL, COM1 to COM9, LPT1 to LPT9) gets
 *   `_` after its stem, so "CON.lava" becomes "CON_.lava".
 * - A segment is cut to at most 200 UTF-8 bytes, leaving room for a
 *   disambiguator inside the 255 byte limit of common file systems.
 *
 * Two different items can still map to the same path (or differ only by letter
 * case, which collides on Windows and macOS). Those get a short suffix derived
 * from the item's content URL, so the result is the same on every run and on
 * every teammate's computer.
 */

import { createHash } from "crypto";

/** The manifest file Magnus keeps at the root of the backup folder. */
export const BACKUP_MANIFEST_NAME = ".magnus-backup.json";

const MAX_SEGMENT_BYTES = 200;
const UNSAFE_CHARACTERS = "/\\:*?\"<>|";
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SAFE_EXTENSION = /^\.[A-Za-z0-9_+-]{1,16}$/;

/** One item to place in the backup. */
export interface IBackupPathInput {
    /** Display names from the top of the Magnus tree down to the item itself. */
    displaySegments: readonly string[];
    /** The content's real file name on the server, e.g. `content.lava`. */
    fileName: string;
    /** The content URL that identifies the item. */
    contentUrl: string;
}

/** An item that could not keep its natural path. */
export interface IDisambiguation {
    contentUrl: string;
    /** The path it would have had. */
    wanted: string;
    /** The path it got. */
    path: string;
}

export interface IBackupPathMap {
    /** Content URL to path, relative to the backup folder. */
    paths: Map<string, string>;
    disambiguated: IDisambiguation[];
}

/** Plain code-unit order, the same on every machine and locale. */
export function compareText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function utf8Length(text: string): number {
    return Buffer.byteLength(text, "utf8");
}

function capBytes(text: string, max: number): string {
    if (utf8Length(text) <= max) {
        return text;
    }

    let out = "";

    for (const char of text) {
        if (utf8Length(out + char) > max) {
            break;
        }
        out += char;
    }

    return out;
}

function isUnsafe(char: string): boolean {
    const code = char.charCodeAt(0);

    return code < 0x20 || code === 0x7f || UNSAFE_CHARACTERS.includes(char);
}

/** Each run of unsafe characters becomes one `-`, or nothing beside an existing `-`. */
function replaceUnsafe(text: string): string {
    const chars = [...text];
    let out = "";
    let i = 0;

    while (i < chars.length) {
        if (!isUnsafe(chars[i])) {
            out += chars[i++];
            continue;
        }

        const before = out.charAt(out.length - 1);

        while (i < chars.length && isUnsafe(chars[i])) {
            i++;
        }

        if (before !== "-" && chars[i] !== "-") {
            out += "-";
        }
    }

    return out;
}

/**
 * One safe path segment from a display name. `suffix` (an extension, already
 * safe) is kept intact: trimming and the length cap apply to the stem only.
 */
export function safeSegment(name: string, suffix: string = ""): string {
    let stem = replaceUnsafe(name).replace(/[. ]+$/, "");

    stem = capBytes(stem, MAX_SEGMENT_BYTES - utf8Length(suffix)).replace(/[. ]+$/, "");

    if (stem === "") {
        stem = "_";
    }

    let segment = stem + suffix;

    if (segment.toLowerCase() === ".git") {
        segment = `_${segment}`;
    }

    const dot = segment.indexOf(".");
    const deviceStem = dot === -1 ? segment : segment.substring(0, dot);

    if (DEVICE_NAME.test(deviceStem)) {
        segment = `${deviceStem}_${segment.substring(deviceStem.length)}`;
    }

    return segment;
}

/** The extension of a content file name, with its dot, or "" when it has none usable. */
export function fileExtension(fileName: string): string {
    const dot = fileName.lastIndexOf(".");

    if (dot <= 0 || dot === fileName.length - 1) {
        return "";
    }

    const extension = fileName.substring(dot);

    return SAFE_EXTENSION.test(extension) ? extension : "";
}

type PathParts = { folders: string[]; stem: string; extension: string };

function fileParts(input: IBackupPathInput): PathParts {
    const segments = input.displaySegments;
    const folders = segments.slice(0, -1).map(s => safeSegment(s));
    const display = segments.length > 0 ? segments[segments.length - 1] : input.fileName;
    const extension = fileExtension(input.fileName);
    const hasExtension = extension !== "" && display.toLowerCase().endsWith(extension.toLowerCase());
    // Keep the display name's own spelling of an extension it already carries.
    const ownExtension = hasExtension ? display.substring(display.length - extension.length) : extension;
    const stemSource = hasExtension ? display.substring(0, display.length - extension.length) : display;
    const segment = safeSegment(stemSource, ownExtension);

    // safeSegment may have adjusted a device name; split again from the result.
    const stem = ownExtension !== "" && segment.endsWith(ownExtension)
        ? segment.substring(0, segment.length - ownExtension.length)
        : segment;

    return { folders, stem, extension: segment.substring(stem.length) };
}

function joinParts(parts: PathParts, disambiguator: string = ""): string {
    const name = disambiguator === "" ? `${parts.stem}${parts.extension}` : `${parts.stem} (${disambiguator})${parts.extension}`;

    return [...parts.folders, name].join("/");
}

/**
 * The part of a content URL that identifies the item on any copy of the
 * server address: everything after the authority. Letter case is kept, because
 * Rock IdKeys inside URLs are case sensitive.
 */
export function contentKey(contentUrl: string): string {
    const match = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(.*)$/i.exec(contentUrl.trim());

    return match ? match[1] : contentUrl.trim();
}

/** The natural path of one item, relative to the backup folder, ignoring collisions. */
export function backupPath(displaySegments: readonly string[], fileName: string): string {
    return joinParts(fileParts({ displaySegments, fileName, contentUrl: "" }));
}

/** The folder a display path maps to, used to describe a run's scope. */
export function scopePrefix(displaySegments: readonly string[]): string {
    return displaySegments.map(s => safeSegment(s)).join("/");
}

/**
 * Normalise the folder chosen in the repository. Slashes of either kind
 * separate levels, empty and `.` levels are dropped, and each level is made
 * safe like a display name. Throws with a plain message on `..` or `.git`.
 * The empty string means the top of the repository.
 */
export function normalizeBaseFolder(folder: string): string {
    const levels = folder.split(/[/\\]+/).map(s => s.trim()).filter(s => s !== "" && s !== ".");

    for (const level of levels) {
        if (level === "..") {
            throw new Error("The backup folder cannot contain \"..\". Choose a folder inside the repository.");
        }
        if (level.toLowerCase() === ".git") {
            throw new Error("The backup folder cannot be inside \".git\".");
        }
    }

    return levels.map(s => safeSegment(s)).join("/");
}

/** A path inside the repository, from the backup folder and a path relative to it. */
export function repoPath(baseFolder: string, relative: string): string {
    return baseFolder === "" ? relative : `${baseFolder}/${relative}`;
}

function disambiguator(contentUrl: string, length: number): string {
    return createHash("sha1").update(contentKey(contentUrl), "utf8").digest("hex").substring(0, length);
}

/**
 * Place every item, resolving collisions.
 *
 * Paths are compared without letter case. An item collides when another item
 * wants the same path, when its path is also a folder of another item, or when
 * it would land on the manifest. When `previous` (the manifest's path to
 * content URL) says one of the colliding items already owns the plain path,
 * that item keeps it; every other colliding item gets ` (xxxxxx)` before its
 * extension, six hex characters of sha1 of its content key, lengthened only in
 * the unlikely case two of those collide too. Items repeating a content URL
 * already seen are ignored.
 */
export function mapBackupPaths(
    items: Iterable<IBackupPathInput>,
    previous: ReadonlyMap<string, string> = new Map()
): IBackupPathMap {
    const unique = new Map<string, PathParts>();

    for (const item of items) {
        if (!unique.has(item.contentUrl)) {
            unique.set(item.contentUrl, fileParts(item));
        }
    }

    const groups = new Map<string, { contentUrl: string; parts: PathParts; wanted: string }[]>();
    const folderKeys = new Set<string>();

    for (const [contentUrl, parts] of unique) {
        const wanted = joinParts(parts);
        const key = wanted.toLowerCase();
        const group = groups.get(key) ?? [];

        group.push({ contentUrl, parts, wanted });
        groups.set(key, group);

        for (let i = 1; i <= parts.folders.length; i++) {
            folderKeys.add(parts.folders.slice(0, i).join("/").toLowerCase());
        }
    }

    const reserved = BACKUP_MANIFEST_NAME.toLowerCase();
    const paths = new Map<string, string>();
    const disambiguated: IDisambiguation[] = [];
    const taken = new Set<string>();
    const needSuffix: { contentUrl: string; parts: PathParts; wanted: string }[] = [];

    for (const key of [...groups.keys()].sort()) {
        const group = groups.get(key)!.sort((a, b) => compareText(a.contentUrl, b.contentUrl));
        const blocked = folderKeys.has(key) || key === reserved;
        let keeper: string | null = null;

        if (!blocked) {
            if (group.length === 1) {
                keeper = group[0].contentUrl;
            }
            else {
                const owner = group.find(g => {
                    const owned = previous.get(g.wanted);

                    return owned !== undefined && contentKey(owned) === contentKey(g.contentUrl);
                });

                keeper = owner ? owner.contentUrl : null;
            }
        }

        for (const member of group) {
            if (member.contentUrl === keeper) {
                paths.set(member.contentUrl, member.wanted);
                taken.add(key);
            }
            else {
                needSuffix.push(member);
            }
        }
    }

    for (const member of needSuffix) {
        let length = 6;
        let path = joinParts(member.parts, disambiguator(member.contentUrl, length));

        while ((taken.has(path.toLowerCase()) || folderKeys.has(path.toLowerCase())) && length < 40) {
            length += 2;
            path = joinParts(member.parts, disambiguator(member.contentUrl, length));
        }

        taken.add(path.toLowerCase());
        paths.set(member.contentUrl, path);
        disambiguated.push({ contentUrl: member.contentUrl, wanted: member.wanted, path });
    }

    disambiguated.sort((a, b) => compareText(a.path, b.path));

    return { paths, disambiguated };
}
