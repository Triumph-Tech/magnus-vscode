/**
 * Planning "a place to work with an AI agent", as pure functions.
 *
 * An agent such as a command line coding tool starts in a folder and reads
 * the notes it finds there. This decides which folder to offer, what note to
 * leave in it, how to add Magnus instructions to a folder the person already
 * uses, and whether to open a terminal when VS Code comes back after opening
 * that folder. The editor does the file and window work; nothing here touches
 * disk.
 */

import { join } from "path";

/** The first line of the note we write. Its presence means the file is ours to refresh. */
// A Markdown comment: it does not show when the file is displayed.
export const AGENTS_MARKER = "[//]: # (magnus-agents-file: written by the Magnus extension for VS Code. Delete this line to stop Magnus from updating this file.)";

export const AGENTS_FILE_NAME = "AGENTS.md";

/** How long a request to open a terminal after opening a folder stays valid. */
export const TERMINAL_REQUEST_TTL_MS = 10 * 60 * 1000;

/** The rule about local copies, shared by every text an agent is given. */
const LOCAL_COPIES_RULE = "Never edit local copies of server files, even if this folder has files with the same names, because they can be out of date.";
const USE_MAGNUS_RULE = "Always read and change server content through the `magnus` command.";

/** The instructions a person copies and gives to an agent. */
export function agentInstructions(): string {
    return [
        "You can read and change the content on my Rock RMS server with the `magnus` command line tool.",
        "Before you use it, run `magnus help agents` and follow what it says.",
        USE_MAGNUS_RULE,
        LOCAL_COPIES_RULE,
        "Changes you propose are not live until I approve them in VS Code."
    ].join(" ");
}

/** The note an agent finds in the folder. Short, plain, and names no product. */
export function agentsFileContent(): string {
    return [
        AGENTS_MARKER,
        "",
        "# Working with Magnus",
        "",
        "You can read and change content on this person's Rock RMS server with the `magnus` command line tool.",
        "",
        "- Before you use it, run `magnus help agents` and follow what it says.",
        `- ${USE_MAGNUS_RULE}`,
        `- ${LOCAL_COPIES_RULE}`,
        "- Changes you propose are not live until the person approves them in VS Code.",
        "- Do not save working copies of server files in this folder. Read them from the server with `magnus` each time.",
        ""
    ].join("\n");
}

export type AgentsFilePlan =
    /** Write the note: there is none yet, or ours is out of date. */
    | { kind: "write"; reason: "new" | "refresh"; content: string }
    /** Leave the file alone: ours is current, or the file belongs to someone else. */
    | { kind: "keep"; reason: "current" | "not-ours" };

/** Decide what to do with `AGENTS.md`, from its current text (null when it does not exist). */
export function planAgentsFile(existing: string | null): AgentsFilePlan {
    const content = agentsFileContent();

    if (existing === null) {
        return { kind: "write", reason: "new", content };
    }
    if (!existing.includes(AGENTS_MARKER)) {
        return { kind: "keep", reason: "not-ours" };
    }

    return existing === content
        ? { kind: "keep", reason: "current" }
        : { kind: "write", reason: "refresh", content };
}

// #region Magnus instructions in a folder the person already uses

/** The line that opens the Magnus section. A Markdown comment, so it does not show. */
export const INSTRUCTIONS_START = "[//]: # (magnus-instructions-start: added by the Magnus extension for VS Code. Running Add Magnus Instructions to This Folder again replaces everything up to the end line.)";
/** The line that closes the Magnus section. */
export const INSTRUCTIONS_END = "[//]: # (magnus-instructions-end)";

const START_PREFIX = "[//]: # (magnus-instructions-start";
const END_PREFIX = "[//]: # (magnus-instructions-end";

/** The other notes file an agent may read at the root of a folder. */
export const CLAUDE_FILE_NAME = "CLAUDE.md";

/**
 * Which file gets the Magnus section. An existing AGENTS.md comes first.
 * Without one, an existing CLAUDE.md is used, because a tool that reads it
 * skips AGENTS.md when both exist. With neither, AGENTS.md is created.
 */
export function instructionsTarget(exists: { agents: boolean; claude: boolean }): { fileName: string; create: boolean } {
    if (exists.agents) {
        return { fileName: AGENTS_FILE_NAME, create: false };
    }
    if (exists.claude) {
        return { fileName: CLAUDE_FILE_NAME, create: false };
    }

    return { fileName: AGENTS_FILE_NAME, create: true };
}

/** The lines of the Magnus section, without its marker lines. This is what the person is shown. */
export function instructionsSectionBody(): string[] {
    return [
        "## Magnus",
        "",
        "You can read and change content on this person's Rock RMS server with the `magnus` command line tool.",
        "",
        "- Before you use it, run `magnus help agents` and follow what it says.",
        `- ${USE_MAGNUS_RULE}`,
        `- ${LOCAL_COPIES_RULE}`,
        "- Changes you propose are not live until the person approves them in VS Code."
    ];
}

/** The whole Magnus section, marker lines included, with no line break after the end line. */
export function instructionsSection(eol = "\n"): string {
    return [INSTRUCTIONS_START, ...instructionsSectionBody(), INSTRUCTIONS_END].join(eol);
}

export type InstructionsPlan =
    /** Write `content` as the whole file. */
    | { kind: "create" | "append" | "replace"; content: string }
    /** The section is already there and current. */
    | { kind: "unchanged" }
    /** A start line with no end line after it: Magnus cannot tell where its section ends. */
    | { kind: "broken" };

/**
 * The file's new text, given its current text (null when it does not exist).
 * Only the Magnus section is ever touched: a new one goes at the end, after a
 * blank line, and an existing one is replaced between its marker lines.
 */
export function planInstructions(existing: string | null): InstructionsPlan {
    if (existing === null || existing === "") {
        return { kind: "create", content: `${instructionsSection()}\n` };
    }

    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const section = instructionsSection(eol);
    const start = findLine(existing, START_PREFIX, 0);

    if (start === null) {
        let base = existing;

        if (!base.endsWith("\n")) {
            base += eol;
        }
        if (!base.endsWith(`${eol}${eol}`) && !base.endsWith("\n\n")) {
            base += eol;
        }

        return { kind: "append", content: `${base}${section}${eol}` };
    }

    const end = findLine(existing, END_PREFIX, start.end);

    if (end === null) {
        return { kind: "broken" };
    }

    const content = `${existing.substring(0, start.start)}${section}${existing.substring(end.end)}`;

    return content === existing ? { kind: "unchanged" } : { kind: "replace", content };
}

/**
 * The first line at or after `from` that starts with `prefix`, as the offsets
 * of its first character and of the character after its last (before any line
 * break), or null.
 */
function findLine(text: string, prefix: string, from: number): { start: number; end: number } | null {
    let lineStart = from;

    // Starting partway into a line means starting at the next one.
    if (from > 0 && text[from - 1] !== "\n") {
        const next = text.indexOf("\n", from);

        if (next === -1) {
            return null;
        }

        lineStart = next + 1;
    }

    while (lineStart <= text.length) {
        const newline = text.indexOf("\n", lineStart);
        const lineEnd = newline === -1 ? text.length : newline;
        const line = text.substring(lineStart, lineEnd).replace(/\r$/, "");

        if (line.startsWith(prefix)) {
            return { start: lineStart, end: lineStart + line.length };
        }
        if (newline === -1) {
            return null;
        }

        lineStart = newline + 1;
    }

    return null;
}

// #endregion

export type FolderPlan =
    /** A folder is already open: use it as it is, writing nothing. */
    | { kind: "use-open-folder"; folder: string }
    /** No folder is open: offer a default, with the words for its button. */
    | { kind: "offer-folder"; suggested: string; label: string };

/**
 * Where to work. An open folder always wins. Otherwise the default is a
 * Magnus folder in Documents, or in the home folder when there is no
 * Documents folder.
 */
export function planAssistantFolder(openFolders: string[], home: string, documentsExists: boolean): FolderPlan {
    if (openFolders.length > 0) {
        return { kind: "use-open-folder", folder: openFolders[0] };
    }

    return documentsExists
        ? { kind: "offer-folder", suggested: join(home, "Documents", "Magnus"), label: "Use Documents/Magnus" }
        : { kind: "offer-folder", suggested: join(home, "Magnus"), label: "Use Magnus in My Home Folder" };
}

/** A request, kept across the restart that opening a folder causes. */
export type TerminalRequest = { folder: string; at: number };

/** Whether two folder paths name the same folder, ignoring case where the system does. */
export function sameFolder(a: string, b: string, platform: string): boolean {
    const tidy = (path: string): string => {
        const trimmed = path.replace(/[\\/]+$/, "");
        const unified = platform === "win32" ? trimmed.replace(/\//g, "\\") : trimmed;

        return platform === "win32" || platform === "darwin" ? unified.toLowerCase() : unified;
    };

    return tidy(a) === tidy(b);
}

/** Read back a stored request, or null when it is not one. */
export function parseTerminalRequest(value: unknown): TerminalRequest | null {
    if (!value || typeof value !== "object") {
        return null;
    }

    const { folder, at } = value as Record<string, unknown>;

    return typeof folder === "string" && typeof at === "number" ? { folder, at } : null;
}

/**
 * What to do with a stored request when the extension starts.
 * "open": this window opened the folder; open a terminal and forget the request.
 * "forget": the request is too old or unreadable.
 * "keep": another window may still be opening it.
 */
export function terminalRequestAction(stored: unknown, openFolders: string[], now: number, platform: string): "open" | "forget" | "keep" | "none" {
    if (stored === undefined || stored === null) {
        return "none";
    }

    const request = parseTerminalRequest(stored);

    if (!request || now - request.at > TERMINAL_REQUEST_TTL_MS || now < request.at) {
        return "forget";
    }

    return openFolders.some(folder => sameFolder(folder, request.folder, platform)) ? "open" : "keep";
}
