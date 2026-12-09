/**
 * The tools `magnus mcp` offers. Each one runs the matching `magnus` command
 * through `run`, so an AI agent using these tools gets exactly what the
 * command does: the same checks, the same pending changes, the same messages.
 * Like the command, there is no tool that pushes, deletes, signs in, undoes
 * or changes a server's mode.
 */

import { McpTool, McpToolResult } from "../core/mcpProtocol";
import { PendingStore } from "../core/pendingStore";
import { CliIo, run } from "./run";

const PENDING_RULE = "In Review mode, the default, the change is held as a pending change: nothing on the server changes until a person reviews and pushes it in VS Code. If the server is in Direct mode, the change goes live at once. The result says which happened.";
const LOCAL_COPIES_RULE = "Never edit local copies of server files, even when the folder you work in has files with the same names: they can be out of date.";

const SERVER_PROPERTY = {
    type: "string",
    description: "Which server, when more than one is signed in. Part of its address is enough. Leave out when only one is signed in."
};
const PATH_PROPERTY = {
    type: "string",
    description: "The file's path as magnus_list shows it, for example \"/Mobile Applications/My App/Pages/Home/Content.xaml\"."
};
const NOTE_PROPERTY = {
    type: "string",
    description: "One line saying what changed. The reviewer and the history show it."
};

type Run = (argv: string[], io: CliIo) => Promise<number>;

export type McpToolDeps = {
    store: PendingStore;
    cwd: string;
    now(): Date;
    /** The command runner. Tests may hand in their own. */
    run?: Run;
};

function text(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/** A path as the command expects it. A leading slash also keeps it from being read as an option. */
function displayPath(value: unknown): string {
    const path = text(value)?.trim() ?? "";

    return path.startsWith("/") ? path : `/${path}`;
}

function withServer(argv: string[], args: Record<string, unknown>): string[] {
    const server = text(args.server)?.trim();

    return server ? [...argv, "-s", server] : argv;
}

function withNote(argv: string[], args: Record<string, unknown>): string[] {
    const note = text(args.note)?.trim();

    return note ? [...argv, "-m", note] : argv;
}

/** Run one command with its output captured, and turn the outcome into a tool result. */
async function runCaptured(deps: McpToolDeps, argv: string[], stdin?: string): Promise<McpToolResult> {
    let out = "";
    let err = "";
    const io: CliIo = {
        out: value => {
            out += value;
        },
        outBytes: bytes => {
            out += Buffer.from(bytes).toString("utf8");
        },
        err: value => {
            err += value;
        },
        readStdin: async () => new Uint8Array(Buffer.from(stdin ?? "", "utf8")),
        isInteractive: false,
        stdinIsTerminal: stdin === undefined,
        confirm: async () => false,
        cwd: deps.cwd,
        store: deps.store,
        now: deps.now
    };

    const code = await (deps.run ?? run)(argv, io);

    if (code !== 0) {
        return { text: (err.trim() || out.trim() || "The magnus command failed."), isError: true };
    }

    return { text: err.trim() ? `${out}\n\n${err.trim()}` : out };
}

function requireText(args: Record<string, unknown>, name: string): string | null {
    const value = text(args[name]);

    return value === undefined || value === "" ? null : value;
}

function missing(name: string): McpToolResult {
    return { text: `${name} is required.`, isError: true };
}

export function magnusMcpTools(deps: McpToolDeps): McpTool[] {
    return [
        {
            name: "magnus_list_servers",
            title: "List Rock servers",
            description: "List the Rock RMS servers signed in through Magnus in VS Code, with each server's mode (review or direct). If none is signed in, ask the person to open VS Code and connect to the server in Magnus.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true, openWorldHint: false },
            call: () => runCaptured(deps, ["servers", "-j"])
        },
        {
            name: "magnus_list",
            title: "List files on a Rock server",
            description: `List what is under a path on the Rock server, as JSON entries with name, path and isFolder. Start at "/" and work down. Use each entry's path exactly in later calls. ${LOCAL_COPIES_RULE}`,
            inputSchema: {
                type: "object",
                properties: {
                    path: { type: "string", description: "The folder to list, for example \"/Mobile Applications\". Leave out for the top." },
                    server: SERVER_PROPERTY
                },
                additionalProperties: false
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
            call: args => runCaptured(deps, withServer(["ls", "-j", displayPath(args.path ?? "/")], args))
        },
        {
            name: "magnus_read",
            title: "Read a file on a Rock server",
            description: `Read a file's live content from the Rock server. If a pending change is waiting for the file, the result says so; read it with pending set to true, because magnus_replace starts from that version. ${LOCAL_COPIES_RULE}`,
            inputSchema: {
                type: "object",
                properties: {
                    path: PATH_PROPERTY,
                    pending: { type: "boolean", description: "Read the pending change waiting for this file instead of the live content." },
                    server: SERVER_PROPERTY
                },
                required: ["path"],
                additionalProperties: false
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
            call: args => {
                if (requireText(args, "path") === null) {
                    return Promise.resolve(missing("path"));
                }

                const argv = ["cat", displayPath(args.path)];

                return runCaptured(deps, withServer(args.pending === true ? [...argv, "-p"] : argv, args));
            }
        },
        {
            name: "magnus_replace",
            title: "Change text in a file on a Rock server",
            description: [
                "Change exact pieces of text in an existing file. Edits apply in order; each old text must match the file exactly once, spaces and line breaks included. If one does not match, nothing is changed: read the file again and include more of the text around it. To delete text, give an empty new text.",
                "Starts from the pending version when one is waiting, so its changes are kept.",
                PENDING_RULE,
                "Keep the file's structure and whitespace apart from your change.",
                LOCAL_COPIES_RULE
            ].join(" "),
            inputSchema: {
                type: "object",
                properties: {
                    path: PATH_PROPERTY,
                    edits: {
                        type: "array",
                        minItems: 1,
                        description: "The edits, applied in order.",
                        items: {
                            type: "object",
                            properties: {
                                old: { type: "string", minLength: 1, description: "The exact text to find. It must appear exactly once." },
                                new: { type: "string", description: "The text to put in its place." }
                            },
                            required: ["old", "new"],
                            additionalProperties: false
                        }
                    },
                    note: NOTE_PROPERTY,
                    server: SERVER_PROPERTY
                },
                required: ["path", "edits", "note"],
                additionalProperties: false
            },
            annotations: { readOnlyHint: false, openWorldHint: false },
            call: args => {
                if (requireText(args, "path") === null) {
                    return Promise.resolve(missing("path"));
                }
                if (requireText(args, "note") === null) {
                    return Promise.resolve(missing("note"));
                }

                // The command reads edits as JSON on standard input and checks them itself.
                return runCaptured(deps, withServer(withNote(["replace", displayPath(args.path)], args), args),
                    JSON.stringify({ edits: args.edits }));
            }
        },
        {
            name: "magnus_propose",
            title: "Replace a whole file on a Rock server",
            description: [
                "Hand over the complete new content of an existing file. Use only for a large rewrite; for smaller changes use magnus_replace. Send the whole file, never a fragment or a diff.",
                PENDING_RULE,
                LOCAL_COPIES_RULE
            ].join(" "),
            inputSchema: {
                type: "object",
                properties: {
                    path: PATH_PROPERTY,
                    content: { type: "string", minLength: 1, description: "The complete new content of the file, exactly as it should be." },
                    note: NOTE_PROPERTY,
                    server: SERVER_PROPERTY
                },
                required: ["path", "content", "note"],
                additionalProperties: false
            },
            annotations: { readOnlyHint: false, openWorldHint: false },
            call: args => {
                if (requireText(args, "path") === null) {
                    return Promise.resolve(missing("path"));
                }
                if (requireText(args, "note") === null) {
                    return Promise.resolve(missing("note"));
                }
                if (typeof args.content !== "string") {
                    return Promise.resolve(missing("content"));
                }

                return runCaptured(deps, withServer(withNote(["propose", displayPath(args.path)], args), args), args.content);
            }
        },
        {
            name: "magnus_pending",
            title: "List pending changes",
            description: "List the pending changes waiting for a person to review and push in VS Code, as JSON. Nothing in this list is live yet.",
            inputSchema: {
                type: "object",
                properties: { server: SERVER_PROPERTY },
                additionalProperties: false
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
            call: args => runCaptured(deps, withServer(["pending", "list", "-j"], args))
        }
    ];
}
