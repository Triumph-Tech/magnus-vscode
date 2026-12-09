/**
 * Names, titles and messages for reviewing a pending change, as pure
 * functions.
 *
 * A review compares two read-only or editable documents in VS Code's diff
 * editor. Their URIs carry a readable folder (so breadcrumbs say which side is
 * which) and the record id in the query. Nothing here imports `vscode`, so the
 * wording and the parsing can be tested without an editor.
 */

/** The three documents a review can show. */
export type ReviewSide = "pending" | "live" | "base";

/** The folder each side shows in breadcrumbs, ahead of the file name. */
export const REVIEW_FOLDERS: Record<ReviewSide, string> = {
    pending: "Your pending change",
    live: "On the server now",
    base: "When you saved your change"
};

const RECORD_ID = /^[a-f0-9]{16}$/;

/** The path of one side of a review, such as `/Your pending change/content.lava`. */
export function reviewPath(side: ReviewSide, fileName: string): string {
    return `/${REVIEW_FOLDERS[side]}/${fileName}`;
}

/** The query that carries the record id. */
export function reviewQuery(id: string): string {
    return `id=${encodeURIComponent(id)}`;
}

/**
 * The record id behind a review URI, or "" when there is none. URIs from
 * before the readable folders carried the id as the first path segment, and
 * an editor restored from an older session may still hold one.
 */
export function reviewIdFrom(path: string, query: string): string {
    for (const part of query.split("&")) {
        const [key, value] = part.split("=");

        if (key === "id" && value !== undefined) {
            let id = value;

            try {
                id = decodeURIComponent(value);
            }
            catch {
                // Keep it as written.
            }

            return RECORD_ID.test(id) ? id : "";
        }
    }

    const legacy = path.split("/")[1] ?? "";

    return RECORD_ID.test(legacy) ? legacy : "";
}

/** The diff tab title for reviewing a change. */
export function reviewTitle(fileName: string): string {
    return `${fileName} (Server ↔ Mine)`;
}

/** The diff tab title for seeing what someone else changed on the server. */
export function serverChangesTitle(fileName: string): string {
    return `${fileName} (Before ↔ Server Now)`;
}

/** The keyboard shortcut text for this computer, such as "Ctrl+Enter". */
export function shortcutText(platform: string, keys: "push" | "review"): string {
    const modifier = platform === "darwin" ? "Cmd" : "Ctrl";

    return keys === "push" ? `${modifier}+Enter` : `${modifier}+Shift+Enter`;
}

export function pushedMessage(fileName: string, host: string): string {
    return `${fileName} is now live on ${host}.`;
}

export function pushedManyMessage(count: number): string {
    return `${count} changes are now live.`;
}

export function alreadyLiveMessage(fileName: string): string {
    return `${fileName} already has this content on the server. Your pending change was cleared.`;
}

export function discardedMessage(fileName: string): string {
    return `Your change to ${fileName} was thrown away. The server was not changed.`;
}

export function discardedManyMessage(count: number): string {
    return `${count} changes were thrown away. The server was not changed.`;
}

export function staleMessage(fileName: string): string {
    return `${fileName} was changed on the server after you saved your change. Nothing was pushed. Compare the two sides, then choose Push Mine Anyway or Discard Mine.`;
}

/** The mode in the status bar, after the Magnus icon. Two spaces, because the icon glyph leaves almost no gap of its own. */
export function modeStatusText(mode: "propose" | "direct"): string {
    return mode === "direct" ? "$(magnus-logo)  Direct mode" : "$(magnus-logo)  Review mode";
}

/** The status bar tooltip while a file from one server is open. */
export function modeStatusTooltip(mode: "propose" | "direct", host: string): string {
    return mode === "direct"
        ? `Direct mode on ${host}. Saving a file, or a change from an AI agent, goes live on this server at once. Click to switch to Review mode.`
        : `Review mode on ${host}. Saving a file, or a change from an AI agent, waits in the Pending list until you push it. Click to switch to Direct mode.`;
}

/** The status bar tooltip with no Magnus file open, when some servers are in direct mode. */
export function directServersTooltip(hosts: string[]): string {
    return hosts.length === 1
        ? `Direct mode on ${hosts[0]}. Saving a file, or a change from an AI agent, goes live on this server at once. Click to change.`
        : `Direct mode on ${hosts.join(", ")}. Saving a file, or a change from an AI agent, goes live on these servers at once. Click to change.`;
}

/**
 * After a push or discard, whether to bring the file itself forward. Only
 * when it already had a tab of its own: the review closing never opens a new
 * tab for a file the person did not have open.
 */
export function showFileAfterTidyUp(fileTabOpen: boolean, reviewClosed: boolean, startedHere: boolean): boolean {
    return fileTabOpen && (reviewClosed || startedHere);
}

/**
 * The Pending view's count badge. It counts pending changes only: the
 * Recently Pushed list below them is history, not something waiting.
 * Undefined when nothing is pending.
 */
export function pendingViewBadge(shown: { pending: number; recentWrites: number }): { value: number; tooltip: string } | undefined {
    const count = shown.pending;

    return count > 0 ? { value: count, tooltip: count === 1 ? "1 pending change" : `${count} pending changes` } : undefined;
}
