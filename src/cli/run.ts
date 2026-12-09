/**
 * The `magnus` command.
 *
 * This is the path agents use: list, read, replace and propose. It has no command that
 * pushes a pending change, deletes anything or signs in. Push lives in VS Code,
 * and the session comes from VS Code. The tools of `magnus mcp` (`mcpTools.ts`)
 * run these same commands through `run`.
 */

import { promises as fs } from "fs";
import { resolve as resolvePath } from "path";
import { contentUrlForItem, normalizeServer } from "../core/itemUris";
import { MagnusHttp, SessionError } from "../core/magnusHttp";
import { buildProposal, fingerprint, PendingRecord, proposedBytes, ServerMode } from "../core/pendingDecisions";
import { PendingStore, SharedSession } from "../core/pendingStore";
import { applyReplacements, decodeUtf8Text, describeReplaceFailure, TextEdit } from "../core/replaceText";
import { joinDisplayPath, PathNotFoundError, resolveDisplayPath, splitDisplayPath } from "../core/treePath";
import { rememberWrite } from "../core/undoWrite";
import { AGENT_GUIDE, USAGE } from "./help";

export type CliIo = {
    out(text: string): void;
    outBytes(bytes: Uint8Array): void;
    err(text: string): void;
    readStdin(): Promise<Uint8Array>;
    /** True only when a person is at an interactive terminal. */
    isInteractive: boolean;
    /** True when nothing is piped in, so reading stdin would wait forever. */
    stdinIsTerminal: boolean;
    /** Ask a yes or no question at the terminal. */
    confirm(question: string): Promise<boolean>;
    cwd: string;
    store: PendingStore;
    now(): Date;
};

class UsageError extends Error { }

type Parsed = {
    positionals: string[];
    server?: string;
    file?: string;
    note?: string;
    old?: string;
    new?: string;
    json: boolean;
    pending: boolean;
};

const VALUE_FLAGS: Record<string, "server" | "file" | "note" | "old" | "new"> = {
    "-s": "server", "--server": "server",
    "-f": "file", "--file": "file",
    "-m": "note", "--note": "note",
    "-o": "old", "--old": "old",
    "-n": "new", "--new": "new"
};

function parseArgs(argv: string[]): Parsed {
    const parsed: Parsed = { positionals: [], json: false, pending: false };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (VALUE_FLAGS[arg]) {
            const value = argv[++i];

            if (value === undefined) {
                throw new UsageError(`${arg} needs a value.`);
            }

            parsed[VALUE_FLAGS[arg]] = value;
        }
        else if (arg === "-j" || arg === "--json") {
            parsed.json = true;
        }
        else if (arg === "-p" || arg === "--pending") {
            parsed.pending = true;
        }
        else if (arg.startsWith("-") && arg !== "-") {
            throw new UsageError(`Unknown option ${arg}.`);
        }
        else {
            parsed.positionals.push(arg);
        }
    }

    return parsed;
}

async function pickSession(io: CliIo, wanted: string | undefined): Promise<SharedSession> {
    const sessions = await io.store.listSessions();

    if (sessions.length === 0) {
        throw new UsageError("No server is signed in. Open VS Code and expand a server in the Magnus sidebar first.");
    }

    if (wanted) {
        const needle = wanted.toLowerCase();
        const matches = sessions.filter(s => s.serverUrl === normalizeServer(wanted) || s.serverUrl.includes(needle));

        if (matches.length === 1) {
            return matches[0];
        }

        throw new UsageError(matches.length === 0
            ? `No signed-in server matches "${wanted}". Signed in: ${sessions.map(s => s.serverUrl).join(", ")}`
            : `"${wanted}" matches more than one server: ${matches.map(s => s.serverUrl).join(", ")}`);
    }

    if (sessions.length === 1) {
        return sessions[0];
    }

    throw new UsageError(`More than one server is signed in. Choose one with -s: ${sessions.map(s => s.serverUrl).join(", ")}`);
}

function describe(record: PendingRecord): Record<string, unknown> {
    return {
        id: record.id,
        server: record.serverUrl,
        path: record.displayPath,
        note: record.note ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        source: record.source
    };
}

/**
 * The name people and agents see for a mode. The stored value "propose" is
 * called review mode; JSON output keeps the stored value.
 */
function modeName(mode: ServerMode): string {
    return mode === "direct" ? "direct" : "review";
}

async function commandServers(io: CliIo, args: Parsed): Promise<number> {
    const sessions = await io.store.listSessions();
    const rows = [];

    for (const session of sessions) {
        rows.push({ server: session.serverUrl, mode: await io.store.getMode(session.serverUrl) });
    }

    if (args.json) {
        io.out(`${JSON.stringify(rows, null, 2)}\n`);
    }
    else if (rows.length === 0) {
        io.out("No server is signed in. Open VS Code and expand a server in the Magnus sidebar.\n");
    }
    else {
        for (const row of rows) {
            io.out(`${row.server}  (${modeName(row.mode)} mode)\n`);
        }
    }

    return 0;
}

async function commandLs(io: CliIo, args: Parsed): Promise<number> {
    const session = await pickSession(io, args.server);
    const http = new MagnusHttp(session.serverUrl, session.cookie);
    const resolved = await resolveDisplayPath(uri => http.listChildren(uri), args.positionals[0] ?? "/");

    if (resolved.item && !resolved.item.isFolder) {
        throw new UsageError(`${resolved.displayPath} is a file. Read it with: magnus cat "${resolved.displayPath}"`);
    }

    const children = await http.listChildren(resolved.item ? resolved.item.uri ?? null : null);
    const parent = splitDisplayPath(resolved.displayPath);
    const rows = children.map(child => ({
        name: child.displayName,
        path: joinDisplayPath([...parent, child.displayName]),
        isFolder: child.isFolder
    }));

    if (args.json) {
        io.out(`${JSON.stringify(rows, null, 2)}\n`);
    }
    else {
        for (const row of rows) {
            io.out(`${row.name}${row.isFolder ? "/" : ""}\n`);
        }
    }

    return 0;
}

type ResolvedFile = { http: MagnusHttp; session: SharedSession; contentUrl: string; displayPath: string };

async function resolveFile(io: CliIo, args: Parsed, command: string): Promise<ResolvedFile> {
    if (!args.positionals[0]) {
        throw new UsageError(`magnus ${command} needs the path of a file.`);
    }

    const session = await pickSession(io, args.server);
    const http = new MagnusHttp(session.serverUrl, session.cookie);
    const resolved = await resolveDisplayPath(uri => http.listChildren(uri), args.positionals[0]);

    if (!resolved.item || resolved.item.isFolder || !resolved.item.uri) {
        throw new UsageError(`${resolved.displayPath} is not a file. List it with: magnus ls "${resolved.displayPath}"`);
    }

    return {
        http,
        session,
        contentUrl: contentUrlForItem(session.serverUrl, resolved.item.uri),
        displayPath: resolved.displayPath
    };
}

async function findPending(io: CliIo, serverUrl: string, contentUrl: string): Promise<PendingRecord | null> {
    const all = await io.store.listPending();

    return all.find(r => r.serverUrl === normalizeServer(serverUrl) && r.contentUrl === contentUrl) ?? null;
}

async function commandCat(io: CliIo, args: Parsed): Promise<number> {
    const file = await resolveFile(io, args, "cat");
    const pending = await findPending(io, file.session.serverUrl, file.contentUrl);

    if (args.pending) {
        if (!pending) {
            throw new UsageError(`There is no pending change for ${file.displayPath}.`);
        }

        io.outBytes(proposedBytes(pending));
        return 0;
    }

    io.outBytes(await file.http.readContent(file.contentUrl));

    if (pending) {
        io.err(`Note: a pending change is waiting for this file. This is the live content. Read the pending version with: magnus cat -p "${file.displayPath}"\n`);
    }

    return 0;
}

/** What the server and the pending store hold for a file right now. */
type FileState = { live: Uint8Array; existing: PendingRecord | null; mode: ServerMode };

async function readState(io: CliIo, file: ResolvedFile): Promise<FileState> {
    return {
        live: await file.http.readContent(file.contentUrl),
        existing: await findPending(io, file.session.serverUrl, file.contentUrl),
        mode: await io.store.getMode(file.session.serverUrl)
    };
}

/**
 * Hand over new content for a file. Propose and replace both end here: in
 * direct mode the content is written live and journaled, otherwise it is held
 * as a pending change. `extra` is added to the JSON report and `lead` goes in
 * front of the plain report.
 */
async function submit(io: CliIo, args: Parsed, file: ResolvedFile, state: FileState, proposed: Uint8Array,
    extra: Record<string, unknown> = {}, lead = ""): Promise<number> {
    const { live, existing, mode } = state;
    const server = file.session.serverUrl;

    if (mode === "direct") {
        if (fingerprint(proposed) === fingerprint(live)) {
            return report(io, args, { result: "no-change", path: file.displayPath, server, ...extra },
                `${lead}No change: ${file.displayPath} already has this content.`);
        }

        await file.http.writeContent(file.contentUrl, proposed);

        const stored = await file.http.readContent(file.contentUrl);
        const after = fingerprint(stored);

        // Kept so a person can put the earlier version back in VS Code. The
        // write has happened either way, so a failure here changes nothing.
        await rememberWrite(io.store, {
            serverUrl: server,
            contentUrl: file.contentUrl,
            displayPath: file.displayPath,
            previous: live,
            written: stored,
            source: "cli",
            note: args.note
        }, io.now());

        if (after !== fingerprint(proposed)) {
            throw new Error(`The server did not keep the content written to ${file.displayPath}. Check the file in VS Code.`);
        }

        await io.store.appendJournal(server, {
            at: io.now().toISOString(),
            contentUrl: file.contentUrl,
            displayPath: file.displayPath,
            fingerprint: after,
            via: "direct",
            note: args.note?.trim() || undefined
        });

        if (existing) {
            await io.store.removePending(existing.id);
        }

        return report(io, args, { result: "written", path: file.displayPath, server, ...extra },
            `${lead}Written live to ${file.displayPath} (direct mode is on for ${server}).`);
    }

    const outcome = buildProposal(existing, {
        serverUrl: server,
        contentUrl: file.contentUrl,
        displayPath: file.displayPath,
        proposed,
        live,
        baseContent: live,
        note: args.note,
        source: "cli"
    }, io.now());

    if (outcome.kind === "no-change") {
        if (existing) {
            await io.store.removePending(existing.id);
        }

        return report(io, args, { result: "no-change", path: file.displayPath, server, ...extra },
            `${lead}No change: ${file.displayPath} already has this content. Nothing is pending.`);
    }

    await io.store.savePending(outcome.record);

    return report(io, args, { result: "pending", ...describe(outcome.record), ...extra },
        `${lead}Pending change ${outcome.record.id} ${outcome.kind} for ${file.displayPath}. Nothing has changed on the server. A person reviews and pushes it in VS Code.`);
}

async function commandPropose(io: CliIo, args: Parsed): Promise<number> {
    const file = await resolveFile(io, args, "propose");
    if (!args.file && io.stdinIsTerminal) {
        throw new UsageError("Give the new content with -f <file>, or pipe it in.");
    }

    const proposed = args.file
        ? new Uint8Array(await fs.readFile(resolvePath(io.cwd, args.file)))
        : await io.readStdin();

    // An empty proposal is almost always a failed pipe, and pushing it would
    // blank a live page.
    if (proposed.byteLength === 0) {
        throw new UsageError("The new content is empty. Nothing was proposed.");
    }

    return submit(io, args, file, await readState(io, file), proposed);
}

/** The edits from -o and -n, or else from JSON on standard input. */
async function readEdits(io: CliIo, args: Parsed): Promise<TextEdit[]> {
    let edits: TextEdit[];

    if (args.old !== undefined || args.new !== undefined) {
        if (args.old === undefined) {
            throw new UsageError("-n needs -o with the old text it replaces.");
        }
        if (args.new === undefined) {
            throw new UsageError("-o needs -n with the new text. To delete the old text, give -n \"\".");
        }

        edits = [{ old: args.old, new: args.new }];
    }
    else {
        if (io.stdinIsTerminal) {
            throw new UsageError("Give the edit with -o \"<old text>\" -n \"<new text>\", or pipe in JSON like {\"edits\":[{\"old\":\"...\",\"new\":\"...\"}]}.");
        }

        const text = Buffer.from(await io.readStdin()).toString("utf8");
        let value: unknown;

        try {
            value = JSON.parse(text);
        }
        catch {
            throw new UsageError("The edits piped in are not valid JSON. Expected {\"edits\":[{\"old\":\"...\",\"new\":\"...\"}]}.");
        }

        const list = (value as { edits?: unknown } | null)?.edits;

        if (!Array.isArray(list) || list.length === 0
            || list.some(e => !e || typeof e !== "object" || typeof e.old !== "string" || typeof e.new !== "string")) {
            throw new UsageError("The edits piped in must look like {\"edits\":[{\"old\":\"...\",\"new\":\"...\"}]}, with at least one edit, and every old and new given as text.");
        }

        edits = list.map(e => ({ old: e.old as string, new: e.new as string }));
    }

    const empty = edits.findIndex(e => e.old === "");

    if (empty !== -1) {
        throw new UsageError(edits.length === 1
            ? "The old text is empty. Give the exact text to find."
            : `The old text of edit ${empty + 1} is empty. Give the exact text to find.`);
    }

    return edits;
}

async function commandReplace(io: CliIo, args: Parsed): Promise<number> {
    const file = await resolveFile(io, args, "replace");
    const edits = await readEdits(io, args);
    const state = await readState(io, file);

    // Start from the held version when there is one, so its changes are kept.
    const startBytes = state.existing ? proposedBytes(state.existing) : state.live;
    const start = decodeUtf8Text(startBytes);

    if (start === null) {
        throw new Error(`${file.displayPath} is not plain text (it is not valid UTF-8), so magnus replace cannot change it. Nothing was changed.`);
    }

    const result = applyReplacements(start, edits);

    if (!result.ok) {
        throw new Error(describeReplaceFailure(result, edits.length));
    }

    const extra = { edits: result.applied };
    const lead = `Applied ${result.applied} ${result.applied === 1 ? "edit" : "edits"}. `;

    if (result.content === start) {
        return report(io, args, { result: "no-change", path: file.displayPath, server: file.session.serverUrl, ...extra },
            `${lead}No change: the new text is the same as the old, so ${file.displayPath} stays as it is.`);
    }

    const proposed = new Uint8Array(Buffer.from(result.content, "utf8"));

    // Pushing an empty file would blank a live page.
    if (proposed.byteLength === 0) {
        throw new Error(`The edits would leave ${file.displayPath} empty. Nothing was changed.`);
    }

    return submit(io, args, file, state, proposed, extra, lead);
}

function report(io: CliIo, args: Parsed, data: Record<string, unknown>, text: string): number {
    io.out(args.json ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);

    return 0;
}

async function commandPending(io: CliIo, args: Parsed): Promise<number> {
    const [action = "list", id] = args.positionals;

    if (action === "list") {
        const wanted = args.server ? (await pickSession(io, args.server)).serverUrl : null;
        const records = (await io.store.listPending()).filter(r => !wanted || r.serverUrl === wanted);

        if (args.json) {
            io.out(`${JSON.stringify(records.map(describe), null, 2)}\n`);
        }
        else if (records.length === 0) {
            io.out("No pending changes.\n");
        }
        else {
            for (const record of records) {
                io.out(`${record.id}  ${record.serverUrl}  ${record.displayPath}${record.note ? `  (${record.note})` : ""}\n`);
            }
        }

        return 0;
    }

    if (action !== "show" && action !== "discard") {
        throw new UsageError(`Unknown: magnus pending ${action}. Use list, show <id> or discard <id>.`);
    }

    const record = id ? await io.store.readPending(id) : null;

    if (!record) {
        throw new UsageError(id ? `There is no pending change ${id}.` : `magnus pending ${action} needs an id from: magnus pending`);
    }

    if (action === "show") {
        if (args.json) {
            io.out(`${JSON.stringify(describe(record), null, 2)}\n`);
        }
        else {
            io.outBytes(proposedBytes(record));
        }

        return 0;
    }

    await io.store.removePending(record.id);

    return report(io, args, { result: "discarded", ...describe(record) },
        `Discarded pending change ${record.id} for ${record.displayPath}. The server was not changed.`);
}

async function commandMode(io: CliIo, args: Parsed): Promise<number> {
    const session = await pickSession(io, args.server);
    const typed = args.positionals[0];

    if (!typed) {
        const mode = await io.store.getMode(session.serverUrl);

        return report(io, args, { server: session.serverUrl, mode }, `${session.serverUrl} is in ${modeName(mode)} mode.`);
    }

    // "propose" is the old name for review mode, still accepted.
    const wanted: ServerMode | null = typed === "review" || typed === "propose" ? "propose" : typed === "direct" ? "direct" : null;

    if (!wanted) {
        throw new UsageError("The mode is either review or direct.");
    }

    // Returning to the safe default needs no ceremony. Leaving it does.
    if (wanted === "direct") {
        if (!io.isInteractive) {
            throw new UsageError("Only a person at a terminal can turn on direct mode. Ask the developer to do it, in VS Code or with: magnus mode direct");
        }

        const agreed = await io.confirm(`Direct mode writes to ${session.serverUrl} at once, with no review. It stays on until you turn it off. Turn it on?`);

        if (!agreed) {
            io.out("Left in review mode.\n");
            return 0;
        }
    }

    await io.store.setMode(session.serverUrl, wanted);

    return report(io, args, { server: session.serverUrl, mode: wanted }, `${session.serverUrl} is now in ${modeName(wanted)} mode.`);
}

/** Run one command. Returns the process exit code. */
export async function run(argv: string[], io: CliIo): Promise<number> {
    const [command, ...rest] = argv;

    try {
        if (!command || command === "help" || command === "-h" || command === "--help") {
            io.out(rest[0] === "agents" ? AGENT_GUIDE : USAGE);
            return 0;
        }

        const args = parseArgs(rest);

        switch (command) {
            case "servers": return await commandServers(io, args);
            case "ls": return await commandLs(io, args);
            case "cat": return await commandCat(io, args);
            case "propose": return await commandPropose(io, args);
            case "replace": return await commandReplace(io, args);
            case "pending": return await commandPending(io, args);
            case "mode": return await commandMode(io, args);
            // Plain `magnus mcp` is served before this runner is reached.
            case "mcp": throw new UsageError("magnus mcp takes no options. An AI agent starts it and talks to it over standard input and output.");
            default: throw new UsageError(`Unknown command "${command}". Run: magnus help`);
        }
    }
    catch (error) {
        if (error instanceof PathNotFoundError) {
            io.err(`${error.message}\n`);

            if (error.available.length > 0) {
                io.err(`Found there: ${error.available.join(", ")}\n`);
            }

            return 2;
        }

        io.err(`${error instanceof Error ? error.message : String(error)}\n`);

        return error instanceof UsageError ? 2 : error instanceof SessionError ? 3 : 1;
    }
}
