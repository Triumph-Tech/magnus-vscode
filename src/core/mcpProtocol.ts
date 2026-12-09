/**
 * The Model Context Protocol, spoken by `magnus mcp`.
 *
 * AI agents start `magnus mcp` and talk to it over standard input and output,
 * one JSON-RPC 2.0 message per line. This file turns one incoming line into
 * the line to send back, or into nothing for a notification. It does no input
 * or output itself, and the tools are handed in, so every rule here can be
 * tested without a server or a process.
 *
 * Two kinds of client are served. Older clients open with `initialize` and
 * then send requests with no version on them. Newer clients (protocol
 * 2026-07-28 and later) put the version on every request in `_meta`, and may
 * ask `server/discover` first. Both get the same tools.
 */

/** Versions that open with `initialize`, newest first. */
export const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
/** Versions that carry the version on every request, newest first. */
export const PER_REQUEST_VERSIONS = ["2026-07-28"] as const;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** How long a client may keep the tool list before asking again: it only changes with a new Magnus. */
const LIST_TTL_MS = 60 * 60 * 1000;

export type McpToolResult = { text: string; isError?: boolean };

export type McpTool = {
    name: string;
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
    call(args: Record<string, unknown>): Promise<McpToolResult>;
};

export type McpServerOptions = {
    name: string;
    version: string;
    instructions: string;
    tools: McpTool[];
};

type Id = string | number;
type Message = Record<string, unknown>;

class ProtocolError extends Error {
    public readonly code: number;
    public readonly data: unknown;

    public constructor(code: number, message: string, data?: unknown) {
        super(message);
        this.code = code;
        this.data = data;
    }
}

function isId(value: unknown): value is Id {
    return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function errorReply(id: Id | null, code: number, message: string, data?: unknown): Message {
    return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

/** The version a newer client put on this request, or undefined for an older client. */
function requestedVersion(params: Message): unknown {
    const meta = params._meta;

    return meta && typeof meta === "object" ? (meta as Message)[META_VERSION] : undefined;
}

export type McpSession = {
    /** One line from the client in, the line to write back out, or null when nothing is owed. */
    handleLine(line: string): Promise<string | null>;
    /** One parsed message in, the reply out, or null when nothing is owed. */
    handleMessage(message: unknown): Promise<Message | null>;
};

/**
 * One connection's worth of protocol. The only state kept is which requests
 * are still running and which of those the client cancelled, since the reply
 * to a cancelled request must not be sent.
 */
export function createMcpSession(options: McpServerOptions): McpSession {
    const tools = new Map(options.tools.map(tool => [tool.name, tool]));
    const inFlight = new Set<Id>();
    const cancelled = new Set<Id>();
    const serverInfo = { name: options.name, version: options.version };

    const toolList = options.tools.map(tool => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: tool.annotations } : {})
    }));

    const capabilities = { tools: { listChanged: false } };

    function initialize(params: Message): Message {
        const asked = params.protocolVersion;
        const protocolVersion = typeof asked === "string" && (HANDSHAKE_VERSIONS as readonly string[]).includes(asked)
            ? asked
            : HANDSHAKE_VERSIONS[0];

        return { protocolVersion, capabilities, serverInfo, instructions: options.instructions };
    }

    function discover(): Message {
        return {
            supportedVersions: [...PER_REQUEST_VERSIONS],
            capabilities,
            instructions: options.instructions,
            ttlMs: LIST_TTL_MS,
            cacheScope: "public"
        };
    }

    async function callTool(params: Message): Promise<Message> {
        const name = params.name;
        const tool = typeof name === "string" ? tools.get(name) : undefined;

        if (!tool) {
            throw new ProtocolError(JSONRPC_INVALID_PARAMS, `Unknown tool: ${String(name)}`);
        }

        const raw = params.arguments;
        const args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
        let result: McpToolResult;

        try {
            result = await tool.call(args);
        }
        catch (error) {
            result = { text: error instanceof Error ? error.message : String(error), isError: true };
        }

        return { content: [{ type: "text", text: result.text }], isError: result.isError === true };
    }

    async function dispatch(method: string, params: Message, perRequest: boolean): Promise<Message> {
        switch (method) {
            case "initialize": return initialize(params);
            case "server/discover": return discover();
            case "ping": return {};
            case "tools/list": return perRequest
                ? { tools: toolList, ttlMs: LIST_TTL_MS, cacheScope: "public" }
                : { tools: toolList };
            case "tools/call": return callTool(params);
            default: throw new ProtocolError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
    }

    async function handleMessage(message: unknown): Promise<Message | null> {
        if (!message || typeof message !== "object" || Array.isArray(message)) {
            return errorReply(null, JSONRPC_INVALID_REQUEST, "Invalid request: expected one JSON-RPC message object.");
        }

        const { id, method } = message as Message;
        const rawParams = (message as Message).params;
        const params = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) ? rawParams as Message : {};

        // A reply from the client to something we never sent. Nothing to do.
        if (method === undefined && ("result" in message || "error" in message)) {
            return null;
        }

        // A notification: never answered, whatever it is.
        if (id === undefined) {
            if (method === "notifications/cancelled" && isId(params.requestId) && inFlight.has(params.requestId)) {
                cancelled.add(params.requestId);
            }
            return null;
        }

        if (!isId(id) || typeof method !== "string" || (message as Message).jsonrpc !== "2.0") {
            return errorReply(isId(id) ? id : null, JSONRPC_INVALID_REQUEST, "Invalid request: a JSON-RPC 2.0 request needs jsonrpc, id and method.");
        }

        const version = requestedVersion(params);
        const perRequest = version !== undefined;

        if (perRequest && !(PER_REQUEST_VERSIONS as readonly unknown[]).includes(version)) {
            return errorReply(id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
                supported: [...PER_REQUEST_VERSIONS, ...HANDSHAKE_VERSIONS],
                requested: version
            });
        }

        let reply: Message;

        inFlight.add(id);

        try {
            const result = await dispatch(method, params, perRequest);

            reply = {
                jsonrpc: "2.0",
                id,
                result: perRequest
                    ? { resultType: "complete", ...result, _meta: { [META_SERVER_INFO]: serverInfo } }
                    : result
            };
        }
        catch (error) {
            reply = error instanceof ProtocolError
                ? errorReply(id, error.code, error.message, error.data)
                : errorReply(id, JSONRPC_INTERNAL_ERROR, error instanceof Error ? error.message : String(error));
        }

        inFlight.delete(id);

        if (cancelled.delete(id)) {
            return null;
        }

        return reply;
    }

    async function handleLine(line: string): Promise<string | null> {
        if (line.trim() === "") {
            return null;
        }

        let message: unknown;

        try {
            message = JSON.parse(line);
        }
        catch {
            return JSON.stringify(errorReply(null, JSONRPC_PARSE_ERROR, "Parse error: the line is not valid JSON."));
        }

        const reply = await handleMessage(message);

        // JSON.stringify never puts a raw line break in its output, so one
        // reply is always one line.
        return reply ? JSON.stringify(reply) : null;
    }

    return { handleLine, handleMessage };
}
