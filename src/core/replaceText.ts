/**
 * Find and replace on the text of one file, as pure functions.
 *
 * This lets an agent change a file without a copy on disk: it names an exact
 * piece of old text and the new text to put in its place. Each old text has to
 * match exactly once, so an edit can never land somewhere the agent did not
 * mean. Nothing here touches disk or network.
 */

import { TextDecoder } from "util";

export type TextEdit = { old: string; new: string };

export type ReplaceResult =
    | { ok: true; content: string; applied: number }
    /** `index` counts from 0. `matches` is 0 or more than 1. */
    | { ok: false; index: number; matches: number };

/** Every place `needle` starts in `haystack`, overlapping ones included. */
function findAll(haystack: string, needle: string): number[] {
    const found: number[] = [];

    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
        found.push(at);
    }

    return found;
}

const BARE_LF = /(?<!\r)\n/g;

function hasBareLf(text: string): boolean {
    return text.replace(BARE_LF, "") !== text;
}

/**
 * Apply the edits in order, each to the result of the one before. Every old
 * text must occur exactly once at the time it is applied, or the whole call
 * fails and no content is returned.
 *
 * When an old text is not found, the file uses Windows line endings (CRLF) and
 * the old text has bare line feeds, the edit is tried again with its line feeds
 * turned into CRLF in both the old and the new text. Agents usually see and
 * type bare line feeds, so this saves a needless failure. Everything outside
 * the replaced text is kept byte for byte.
 */
export function applyReplacements(content: string, edits: TextEdit[]): ReplaceResult {
    let current = content;

    for (let index = 0; index < edits.length; index++) {
        let { old: oldText, new: newText } = edits[index];
        let found = findAll(current, oldText);

        if (found.length === 0 && current.includes("\r\n") && hasBareLf(oldText)) {
            oldText = oldText.replace(BARE_LF, "\r\n");
            newText = newText.replace(BARE_LF, "\r\n");
            found = findAll(current, oldText);
        }

        if (found.length !== 1) {
            return { ok: false, index, matches: found.length };
        }

        current = current.slice(0, found[0]) + newText + current.slice(found[0] + oldText.length);
    }

    return { ok: true, content: current, applied: edits.length };
}

/** A plain sentence saying which edit failed and why. */
export function describeReplaceFailure(failure: { index: number; matches: number }, total: number): string {
    const which = total === 1 ? "The edit" : `Edit ${failure.index + 1} of ${total}`;
    const why = failure.matches === 0
        ? "its old text was not found in the file (0 matches). Check spaces, line breaks and capitals against the file."
        : `its old text was found ${failure.matches} times, so it is not clear which one to change. Include more of the surrounding text so it matches once.`;

    return `${which} failed: ${why} Nothing was changed.`;
}

/**
 * The bytes as text, or null when they are not valid UTF-8. A byte order mark
 * is kept in the text, so encoding the result again gives back the same bytes.
 */
export function decodeUtf8Text(bytes: Uint8Array): string | null {
    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }
    catch {
        return null;
    }
}
