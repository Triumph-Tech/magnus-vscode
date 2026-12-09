import { describe, expect, it } from "vitest";
import { magnusMcpTools } from "../cli/mcpTools";
import { createMcpSession, McpSession, McpTool } from "../core/mcpProtocol";
import { PendingStore } from "../core/pendingStore";

function echoTool(overrides: Partial<McpTool> = {}): McpTool {
    return {
        name: "echo",
        title: "Echo",
        description: "Says it back.",
        inputSchema: { type: "object", properties: { words: { type: "string" } } },
        call: async args => ({ text: `you said ${String(args.words)}` }),
        ...overrides
    };
}

function session(tools: McpTool[] = [echoTool()]): McpSession {
    return createMcpSession({ name: "magnus", version: "1.3.0", instructions: "Be careful.", tools });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function ask(line: unknown, tools?: McpTool[]): Promise<Record<string, any>> {
    const reply = await session(tools).handleLine(typeof line === "string" ? line : JSON.stringify(line));

    expect(reply).not.toBeNull();
    expect(reply).not.toContain("\n");

    return JSON.parse(reply as string);
}

describe("initialize", () => {
    it("echoes a version it supports, with tools, its name and the instructions", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } });

        expect(reply).toEqual({
            jsonrpc: "2.0",
            id: 1,
            result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: "magnus", version: "1.3.0" },
                instructions: "Be careful."
            }
        });
    });

    it("answers an unknown version with its newest handshake version", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: "1999-01-01" } });

        expect(reply.result.protocolVersion).toBe("2025-11-25");
    });

    it("answers ping with an empty result", async () => {
        expect(await ask({ jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    });
});

describe("clients that put the version on every request", () => {
    const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };

    it("describes the server through server/discover", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: 1, method: "server/discover", params: meta });

        expect(reply.result).toMatchObject({
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: { listChanged: false } },
            instructions: "Be careful.",
            cacheScope: "public",
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "magnus", version: "1.3.0" } }
        });
        expect(typeof reply.result.ttlMs).toBe("number");
    });

    it("marks results complete and cacheable", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: 2, method: "tools/list", params: meta });

        expect(reply.result.resultType).toBe("complete");
        expect(reply.result.tools.map((t: { name: string }) => t.name)).toEqual(["echo"]);
        expect(reply.result.cacheScope).toBe("public");
    });

    it("refuses a version it does not know and lists the ones it does", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } });

        expect(reply.error.code).toBe(-32022);
        expect(reply.error.data.requested).toBe("2099-01-01");
        expect(reply.error.data.supported).toContain("2026-07-28");
    });
});

describe("tools", () => {
    it("lists every tool with its schema, and the magnus tools include no push, delete, sign-in, undo or mode tool", async () => {
        const tools = magnusMcpTools({ store: new PendingStore("/nowhere"), cwd: "/", now: () => new Date() });
        const reply = await ask({ jsonrpc: "2.0", id: 1, method: "tools/list" }, tools);
        const names: string[] = reply.result.tools.map((t: { name: string }) => t.name);

        expect(names).toEqual(["magnus_list_servers", "magnus_list", "magnus_read", "magnus_replace", "magnus_propose", "magnus_pending"]);
        expect(names.filter(name => /push|delete|remove|discard|sign|login|undo|mode/i.test(name))).toEqual([]);

        for (const tool of reply.result.tools) {
            expect(tool.inputSchema.type).toBe("object");
            expect(tool.description.length).toBeGreaterThan(20);
        }

        const writers = reply.result.tools.filter((t: { name: string }) => t.name === "magnus_replace" || t.name === "magnus_propose");

        for (const tool of writers) {
            expect(tool.description).toContain("pending change");
            expect(tool.description).toContain("Direct mode");
            expect(tool.description).toContain("Never edit local copies");
            expect(tool.inputSchema.required).toContain("note");
        }
    });

    it("calls a tool and returns its text", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "echo", arguments: { words: "hello" } } });

        expect(reply).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "you said hello" }], isError: false } });
    });

    it("reports a tool's failure as a tool error, not a protocol error", async () => {
        const failing = echoTool({ call: async () => ({ text: "Open VS Code and connect to the server in Magnus first.", isError: true }) });
        const reply = await ask({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "echo", arguments: {} } }, [failing]);

        expect(reply.result).toEqual({ content: [{ type: "text", text: "Open VS Code and connect to the server in Magnus first." }], isError: true });
    });

    it("turns a tool that throws into a tool error", async () => {
        const throwing = echoTool({
            call: async () => {
                throw new Error("The server did not answer.");
            }
        });
        const reply = await ask({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "echo" } }, [throwing]);

        expect(reply.result.isError).toBe(true);
        expect(reply.result.content[0].text).toBe("The server did not answer.");
    });

    it("refuses a tool that does not exist", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "magnus_push" } });

        expect(reply.error.code).toBe(-32602);
    });
});

describe("messages that are not ordinary requests", () => {
    it("answers an unknown method with -32601", async () => {
        const reply = await ask({ jsonrpc: "2.0", id: 4, method: "resources/list" });

        expect(reply).toEqual({ jsonrpc: "2.0", id: 4, error: { code: -32601, message: "Method not found: resources/list" } });
    });

    it("answers a line that is not JSON with a parse error and a null id", async () => {
        const reply = await ask("{not json");

        expect(reply.id).toBeNull();
        expect(reply.error.code).toBe(-32700);
    });

    it("answers a message that is not a request with invalid request", async () => {
        expect((await ask("[1,2]")).error.code).toBe(-32600);
        expect((await ask({ id: 5, method: "ping" })).error.code).toBe(-32600);
    });

    it("never answers a notification, known or not", async () => {
        const s = session();

        expect(await s.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeNull();
        expect(await s.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/whatever", params: {} }))).toBeNull();
        expect(await s.handleLine("")).toBeNull();
    });

    it("sends nothing for a request the client cancelled while it ran", async () => {
        let release: () => void = () => undefined;
        const slow = echoTool({
            call: () => new Promise(resolve => {
                release = () => resolve({ text: "late" });
            })
        });
        const s = session([slow]);
        const pending = s.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "echo" } }));

        expect(await s.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 11 } }))).toBeNull();
        release();
        expect(await pending).toBeNull();

        // The same id used again later is answered as usual.
        const again = s.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "echo" } }));

        release();
        expect(JSON.parse((await again) as string).result.content[0].text).toBe("late");
    });
});
