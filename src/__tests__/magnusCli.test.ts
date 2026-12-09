import { mkdtempSync, rmSync, writeFileSync } from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MCP_INSTRUCTIONS } from "../cli/help";
import { magnusMcpTools } from "../cli/mcpTools";
import { McpTool, McpToolResult } from "../core/mcpProtocol";
import { CliIo, run } from "../cli/run";
import { fingerprint } from "../core/pendingDecisions";
import { PendingStore } from "../core/pendingStore";

/**
 * The CLI against a stand-in for the Magnus plugin: a tree of two levels and
 * one file whose content can be read and written. Requests without the shared
 * session cookie get 401, as Rock answers.
 */

const HOME_PATH = "/Mobile Applications/My App/Home.xaml";
const CONTENT_ROUTE = "/api/TriumphTech/Magnus/mobileapps/1/Home.xaml";

let server: http.Server;
let serverUrl: string;
let store: PendingStore;
let work: string;
let live: string;
let writes: number;

function makeIo(overrides: Partial<CliIo> = {}): CliIo & { stdout: string; stderr: string } {
    const io = {
        stdout: "",
        stderr: "",
        out(text: string) { io.stdout += text; },
        outBytes(bytes: Uint8Array) { io.stdout += Buffer.from(bytes).toString("utf8"); },
        err(text: string) { io.stderr += text; },
        readStdin: async () => new Uint8Array(),
        isInteractive: false,
        stdinIsTerminal: false,
        confirm: async () => true,
        cwd: work,
        store,
        now: () => new Date("2026-12-04T19:00:00.000Z"),
        ...overrides
    };

    return io;
}

const piped = (text: string): Partial<CliIo> => ({ readStdin: async () => new Uint8Array(Buffer.from(text, "utf8")) });

beforeEach(async () => {
    live = "<StackLayout>old</StackLayout>";
    writes = 0;
    work = mkdtempSync(join(tmpdir(), "magnus-cli-"));
    store = new PendingStore(join(work, "store"));

    server = http.createServer((req, res) => {
        if (req.headers.cookie !== ".ROCK=session") {
            res.writeHead(401).end();
            return;
        }

        const json = (value: unknown): void => { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value)); };

        if (req.url === "/api/TriumphTech/Magnus/GetTreeItems/root") {
            json([{ DisplayName: "Mobile Applications", Uri: "/api/TriumphTech/Magnus/GetTreeItems/mobileapps", IsFolder: true }]);
        }
        else if (req.url === "/api/TriumphTech/Magnus/GetTreeItems/mobileapps") {
            json([{ DisplayName: "My App", Uri: "/api/TriumphTech/Magnus/GetTreeItems/mobileapps/1", IsFolder: true }]);
        }
        else if (req.url === "/api/TriumphTech/Magnus/GetTreeItems/mobileapps/1") {
            json([{ DisplayName: "Home.xaml", Uri: CONTENT_ROUTE, IsFolder: false }]);
        }
        else if (req.url === CONTENT_ROUTE && req.method === "GET") {
            res.writeHead(200).end(live);
        }
        else if (req.url === CONTENT_ROUTE && req.method === "POST") {
            const chunks: Buffer[] = [];

            req.on("data", chunk => chunks.push(chunk as Buffer));
            req.on("end", () => {
                live = Buffer.concat(chunks).toString("utf8");
                writes++;
                res.writeHead(200).end("ok");
            });
        }
        else {
            res.writeHead(404).end();
        }
    });

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await store.saveSession(serverUrl, ".ROCK=session");
});

afterEach(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(work, { recursive: true, force: true });
});

describe("magnus ls and cat", () => {
    it("lists by display name and marks folders", async () => {
        const io = makeIo();

        expect(await run(["ls", "/Mobile Applications"], io)).toBe(0);
        expect(io.stdout).toBe("My App/\n");
    });

    it("lists as JSON with the path to use next", async () => {
        const io = makeIo();

        await run(["ls", "-j", "/Mobile Applications/My App"], io);
        expect(JSON.parse(io.stdout)).toEqual([{ name: "Home.xaml", path: HOME_PATH, isFolder: false }]);
    });

    it("prints live content", async () => {
        const io = makeIo();

        expect(await run(["cat", HOME_PATH], io)).toBe(0);
        expect(io.stdout).toBe("<StackLayout>old</StackLayout>");
        expect(io.stderr).toBe("");
    });

    it("names what exists when a path is wrong", async () => {
        const io = makeIo();

        expect(await run(["cat", "/Mobile Applications/Other/Home.xaml"], io)).toBe(2);
        expect(io.stderr).toContain("Found there: My App");
    });
});

describe("magnus propose in review mode", () => {
    it("stores a pending change and leaves the server alone", async () => {
        const io = makeIo(piped("<StackLayout>new</StackLayout>"));

        expect(await run(["propose", HOME_PATH, "-m", "Reworded the greeting"], io)).toBe(0);

        const pending = await store.listPending();

        expect(pending).toHaveLength(1);
        expect(pending[0].displayPath).toBe(HOME_PATH);
        expect(pending[0].contentUrl).toBe(`${serverUrl}${CONTENT_ROUTE}`);
        expect(pending[0].note).toBe("Reworded the greeting");
        expect(pending[0].baseFingerprint).toBe(fingerprint(Buffer.from("<StackLayout>old</StackLayout>")));
        expect(Buffer.from(pending[0].contentBase64, "base64").toString("utf8")).toBe("<StackLayout>new</StackLayout>");
        expect(live).toBe("<StackLayout>old</StackLayout>");
        expect(writes).toBe(0);
    });

    it("reads the proposal from a file", async () => {
        writeFileSync(join(work, "new.xaml"), "from file");

        expect(await run(["propose", HOME_PATH, "-f", "new.xaml"], makeIo())).toBe(0);
        expect(Buffer.from((await store.listPending())[0].contentBase64, "base64").toString("utf8")).toBe("from file");
    });

    it("keeps one pending change per file when proposing twice", async () => {
        await run(["propose", HOME_PATH], makeIo(piped("first")));
        await run(["propose", HOME_PATH], makeIo(piped("second")));

        const pending = await store.listPending();

        expect(pending).toHaveLength(1);
        expect(Buffer.from(pending[0].contentBase64, "base64").toString("utf8")).toBe("second");
    });

    it("refuses an empty proposal", async () => {
        const io = makeIo(piped(""));

        expect(await run(["propose", HOME_PATH], io)).toBe(2);
        expect(await store.listPending()).toEqual([]);
    });

    it("holds nothing when the content is already live", async () => {
        const io = makeIo(piped("<StackLayout>old</StackLayout>"));

        expect(await run(["propose", HOME_PATH], io)).toBe(0);
        expect(io.stdout).toContain("No change");
        expect(await store.listPending()).toEqual([]);
    });

    it("tells cat about the pending version and prints it on request", async () => {
        await run(["propose", HOME_PATH], makeIo(piped("proposed")));

        const liveRead = makeIo();
        await run(["cat", HOME_PATH], liveRead);
        expect(liveRead.stdout).toBe("<StackLayout>old</StackLayout>");
        expect(liveRead.stderr).toContain("a pending change is waiting");

        const pendingRead = makeIo();
        await run(["cat", "-p", HOME_PATH], pendingRead);
        expect(pendingRead.stdout).toBe("proposed");
    });

    it("lists and discards pending changes without touching the server", async () => {
        await run(["propose", HOME_PATH, "-m", "note"], makeIo(piped("proposed")));

        const list = makeIo();
        await run(["pending", "-j"], list);
        const [entry] = JSON.parse(list.stdout);
        expect(entry.path).toBe(HOME_PATH);

        expect(await run(["pending", "discard", entry.id], makeIo())).toBe(0);
        expect(await store.listPending()).toEqual([]);
        expect(writes).toBe(0);
    });
});

describe("magnus replace", () => {
    const pendingText = async (): Promise<string> =>
        Buffer.from((await store.listPending())[0].contentBase64, "base64").toString("utf8");

    beforeEach(() => {
        live = "﻿<StackLayout>\r\n  <Label Text=\"Hi\" />\r\n</StackLayout>";
    });

    it("holds a pending change with only that text changed", async () => {
        const io = makeIo();

        expect(await run(["replace", HOME_PATH, "-o", "\"Hi\"", "-n", "\"Hello\"", "-m", "Warmer greeting", "-j"], io)).toBe(0);

        const pending = await store.listPending();

        expect(pending).toHaveLength(1);
        expect(await pendingText()).toBe("﻿<StackLayout>\r\n  <Label Text=\"Hello\" />\r\n</StackLayout>");
        expect(pending[0].note).toBe("Warmer greeting");
        expect(pending[0].baseFingerprint).toBe(fingerprint(Buffer.from(live, "utf8")));
        expect(JSON.parse(io.stdout)).toMatchObject({ result: "pending", path: HOME_PATH, edits: 1, id: pending[0].id });
        expect(writes).toBe(0);
    });

    it("starts from the pending version and keeps its base fingerprint", async () => {
        const base = fingerprint(Buffer.from(live, "utf8"));

        await run(["replace", HOME_PATH, "-o", "Hi", "-n", "Hello"], makeIo());
        live = "changed by someone else";

        expect(await run(["replace", HOME_PATH, "-o", "Label", "-n", "Span"], makeIo())).toBe(0);

        const pending = await store.listPending();

        expect(pending).toHaveLength(1);
        expect(await pendingText()).toBe("﻿<StackLayout>\r\n  <Span Text=\"Hello\" />\r\n</StackLayout>");
        expect(pending[0].baseFingerprint).toBe(base);
    });

    it("fails on an ambiguous match and stores nothing", async () => {
        const io = makeIo();

        expect(await run(["replace", HOME_PATH, "-o", "StackLayout", "-n", "Grid"], io)).toBe(1);
        expect(io.stderr).toContain("found 2 times");
        expect(io.stderr).toContain("Nothing was changed");
        expect(await store.listPending()).toEqual([]);
    });

    it("applies JSON edits from stdin in order, with the CRLF retry", async () => {
        const edits = { edits: [{ old: "<StackLayout>\n  <Label", new: "<Grid>\n  <Label" }, { old: "</StackLayout>", new: "</Grid>" }] };
        const io = makeIo(piped(JSON.stringify(edits)));

        expect(await run(["replace", HOME_PATH, "-j"], io)).toBe(0);
        expect(await pendingText()).toBe("﻿<Grid>\r\n  <Label Text=\"Hi\" />\r\n</Grid>");
        expect(JSON.parse(io.stdout).edits).toBe(2);
    });

    it("stores nothing when a later JSON edit fails", async () => {
        const io = makeIo(piped(JSON.stringify({ edits: [{ old: "Hi", new: "Hello" }, { old: "missing", new: "x" }] })));

        expect(await run(["replace", HOME_PATH], io)).toBe(1);
        expect(io.stderr).toContain("Edit 2 of 2 failed");
        expect(await store.listPending()).toEqual([]);
    });

    it("treats a missing -n, an empty old text and bad JSON as usage errors", async () => {
        expect(await run(["replace", HOME_PATH, "-o", "Hi"], makeIo())).toBe(2);
        expect(await run(["replace", HOME_PATH, "-o", "", "-n", "x"], makeIo())).toBe(2);
        expect(await run(["replace", HOME_PATH], makeIo(piped("not json")))).toBe(2);
        expect(await store.listPending()).toEqual([]);
    });

    it("deletes text when -n is given as empty", async () => {
        expect(await run(["replace", HOME_PATH, "-o", " Text=\"Hi\"", "-n", ""], makeIo())).toBe(0);
        expect(await pendingText()).toBe("﻿<StackLayout>\r\n  <Label />\r\n</StackLayout>");
    });

    it("reports no change when the new text equals the old", async () => {
        const io = makeIo();

        expect(await run(["replace", HOME_PATH, "-o", "Hi", "-n", "Hi", "-j"], io)).toBe(0);
        expect(JSON.parse(io.stdout)).toEqual({ result: "no-change", path: HOME_PATH, server: serverUrl, edits: 1 });
        expect(await store.listPending()).toEqual([]);
    });

    it("refuses content that is not UTF-8", async () => {
        await run(["propose", HOME_PATH], makeIo({ readStdin: async () => new Uint8Array([0xff, 0xfe, 0x41]) }));

        const io = makeIo();

        expect(await run(["replace", HOME_PATH, "-o", "A", "-n", "B"], io)).toBe(1);
        expect(io.stderr).toContain("not valid UTF-8");
    });

    it("writes live in direct mode and records it", async () => {
        await store.setMode(serverUrl, "direct");

        const io = makeIo();

        expect(await run(["replace", HOME_PATH, "-o", "Hi", "-n", "Hello", "-m", "quick fix", "-j"], io)).toBe(0);
        expect(live).toBe("﻿<StackLayout>\r\n  <Label Text=\"Hello\" />\r\n</StackLayout>");
        expect(JSON.parse(io.stdout)).toEqual({ result: "written", path: HOME_PATH, server: serverUrl, edits: 1 });
        expect(await store.listPending()).toEqual([]);
        expect((await store.readJournal(serverUrl))[0]).toMatchObject({ via: "direct", note: "quick fix" });
    });
});

describe("magnus mode", () => {
    it("refuses to turn on direct mode without a person at a terminal", async () => {
        const io = makeIo();

        expect(await run(["mode", "direct"], io)).toBe(2);
        expect(await store.getMode(serverUrl)).toBe("propose");
    });

    it("stays in review mode when the person declines", async () => {
        const io = makeIo({ isInteractive: true, confirm: async () => false });

        await run(["mode", "direct"], io);
        expect(io.stdout).toBe("Left in review mode.\n");
        expect(await store.getMode(serverUrl)).toBe("propose");
    });

    it("writes live in direct mode, records it, and clears the pending change", async () => {
        await run(["propose", HOME_PATH], makeIo(piped("held")));
        await run(["mode", "direct"], makeIo({ isInteractive: true }));
        expect(await store.getMode(serverUrl)).toBe("direct");

        const io = makeIo(piped("direct write"));

        expect(await run(["propose", HOME_PATH, "-m", "quick fix"], io)).toBe(0);
        expect(live).toBe("direct write");
        expect(io.stdout).toContain("Written live");
        expect(await store.listPending()).toEqual([]);
        expect(await store.readJournal(serverUrl)).toEqual([{
            at: "2026-12-04T19:00:00.000Z",
            contentUrl: `${serverUrl}${CONTENT_ROUTE}`,
            displayPath: HOME_PATH,
            fingerprint: fingerprint(Buffer.from("direct write")),
            via: "direct",
            note: "quick fix"
        }]);
    });

    it("remembers what a direct write replaced, without changing what it prints", async () => {
        await store.setMode(serverUrl, "direct");

        const io = makeIo(piped("direct write"));

        expect(await run(["propose", HOME_PATH, "-m", "quick fix"], io)).toBe(0);
        expect(io.stdout).toBe(`Written live to ${HOME_PATH} (direct mode is on for ${serverUrl}).\n`);

        const records = await store.listUndo(new Date("2026-12-04T19:00:00.000Z"));

        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
            source: "cli",
            serverUrl,
            contentUrl: `${serverUrl}${CONTENT_ROUTE}`,
            displayPath: HOME_PATH,
            previousSha256: fingerprint(Buffer.from("<StackLayout>old</StackLayout>")),
            writtenSha256: fingerprint(Buffer.from("direct write")),
            note: "quick fix"
        });
    });

    it("remembers nothing when a direct write changes nothing", async () => {
        await store.setMode(serverUrl, "direct");

        expect(await run(["propose", HOME_PATH], makeIo(piped("<StackLayout>old</StackLayout>")))).toBe(0);
        expect(await store.listUndo(new Date("2026-12-04T19:00:00.000Z"))).toEqual([]);
    });

    it("returns to review mode without a prompt", async () => {
        await store.setMode(serverUrl, "direct");

        const io = makeIo({
            confirm: async () => {
                throw new Error("no prompt expected");
            }
        });

        expect(await run(["mode", "review"], io)).toBe(0);
        expect(io.stdout).toBe(`${serverUrl} is now in review mode.\n`);
        expect(await store.getMode(serverUrl)).toBe("propose");
    });

    it("still accepts propose as the old name for review mode", async () => {
        await store.setMode(serverUrl, "direct");

        const io = makeIo();

        expect(await run(["mode", "propose"], io)).toBe(0);
        expect(io.stdout).toBe(`${serverUrl} is now in review mode.\n`);
        expect(await store.getMode(serverUrl)).toBe("propose");
    });

    it("shows review mode by name and keeps the stored value in JSON", async () => {
        const text = makeIo();
        const json = makeIo();

        await run(["mode"], text);
        await run(["mode", "-j"], json);
        expect(text.stdout).toBe(`${serverUrl} is in review mode.\n`);
        expect(JSON.parse(json.stdout)).toEqual({ server: serverUrl, mode: "propose" });
    });

    it("rejects an unknown mode and names the two it accepts", async () => {
        const io = makeIo();

        expect(await run(["mode", "staging"], io)).toBe(2);
        expect(io.stderr).toBe("The mode is either review or direct.\n");
    });
});

describe("magnus servers", () => {
    it("says review mode and direct mode", async () => {
        const io = makeIo();

        await run(["servers"], io);
        expect(io.stdout).toBe(`${serverUrl}  (review mode)\n`);

        await store.setMode(serverUrl, "direct");
        const direct = makeIo();

        await run(["servers"], direct);
        expect(direct.stdout).toBe(`${serverUrl}  (direct mode)\n`);
    });

    it("keeps the stored mode value in JSON", async () => {
        const io = makeIo();

        await run(["servers", "-j"], io);
        expect(JSON.parse(io.stdout)).toEqual([{ server: serverUrl, mode: "propose" }]);
    });
});

describe("sessions", () => {
    it("explains how to sign in when the session is rejected", async () => {
        await store.saveSession(serverUrl, ".ROCK=expired");

        const io = makeIo();

        expect(await run(["ls"], io)).toBe(3);
        expect(io.stderr).toContain("Open VS Code and expand this server");
    });

    it("explains how to sign in when there is no session", async () => {
        await store.removeSession(serverUrl);

        const io = makeIo();

        expect(await run(["ls"], io)).toBe(2);
        expect(io.stderr).toContain("No server is signed in");
    });

    it("never says assistant in help text", async () => {
        for (const argv of [["help"], ["help", "agents"]]) {
            const io = makeIo();

            await run(argv, io);
            expect(io.stdout.toLowerCase()).not.toContain("assistant");
            expect(io.stdout).not.toContain("propose mode");
        }
    });

    it("has no command that pushes, writes or deletes", async () => {
        for (const command of ["push", "write", "rm", "delete", "login"]) {
            expect(await run([command, HOME_PATH], makeIo())).toBe(2);
        }
        expect(writes).toBe(0);
    });
});

describe("bare magnus", () => {
    it("prints help that points AI agents at magnus help agents", async () => {
        const io = makeIo();

        expect(await run([], io)).toBe(0);
        expect(io.stdout).toContain("magnus help agents");
        expect(io.stdout).toContain("magnus mcp");
    });
});

describe("magnus mcp tools", () => {
    const tools = (): Map<string, McpTool> => new Map(magnusMcpTools({ store, cwd: work, now: () => new Date("2026-12-04T19:00:00.000Z") }).map(t => [t.name, t]));
    const call = (name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> => tools().get(name)!.call(args);

    it("lists servers with their mode", async () => {
        const result = await call("magnus_list_servers");

        expect(result.isError).toBeFalsy();
        expect(JSON.parse(result.text)).toEqual([{ server: serverUrl, mode: "propose" }]);
    });

    it("lists and reads by display path", async () => {
        expect(JSON.parse((await call("magnus_list", { path: "/Mobile Applications/My App" })).text))
            .toEqual([{ name: "Home.xaml", path: HOME_PATH, isFolder: false }]);
        expect((await call("magnus_read", { path: HOME_PATH })).text).toBe("<StackLayout>old</StackLayout>");
    });

    it("holds a replace as a pending change, says so, and leaves the server alone", async () => {
        const result = await call("magnus_replace", { path: HOME_PATH, edits: [{ old: "old", new: "new" }], note: "Renamed" });

        expect(result.isError).toBeFalsy();
        expect(result.text).toContain("Nothing has changed on the server");
        expect(writes).toBe(0);

        const pending = JSON.parse((await call("magnus_pending")).text);

        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({ path: HOME_PATH, note: "Renamed" });

        const read = await call("magnus_read", { path: HOME_PATH });

        expect(read.text).toContain("<StackLayout>old</StackLayout>");
        expect(read.text).toContain("a pending change is waiting");
        expect((await call("magnus_read", { path: HOME_PATH, pending: true })).text).toBe("<StackLayout>new</StackLayout>");
    });

    it("says the change went live when the server is in Direct mode", async () => {
        await store.setMode(serverUrl, "direct");

        const result = await call("magnus_propose", { path: HOME_PATH, content: "<StackLayout>whole</StackLayout>", note: "Rebuilt" });

        expect(result.text).toContain("Written live");
        expect(live).toBe("<StackLayout>whole</StackLayout>");
    });

    it("returns failures as tool errors with the command's own message", async () => {
        const ambiguous = await call("magnus_replace", { path: HOME_PATH, edits: [{ old: "zzz", new: "y" }], note: "x" });

        expect(ambiguous.isError).toBe(true);
        expect(writes).toBe(0);
        expect((await call("magnus_replace", { path: HOME_PATH, edits: [{ old: "old", new: "y" }] })).isError).toBe(true);
        expect((await call("magnus_propose", { path: HOME_PATH, content: "", note: "x" })).text).toContain("empty");

        await store.removeSession(serverUrl);

        const signedOut = await call("magnus_list");

        expect(signedOut.isError).toBe(true);
        expect(signedOut.text).toContain("Open VS Code");
    });

    it("never treats a path as an option", async () => {
        const result = await call("magnus_read", { path: "-p" });

        expect(result.isError).toBe(true);
        expect(result.text).not.toContain("Unknown option");
    });

    it("gives agents the rules in the instructions", () => {
        expect(MCP_INSTRUCTIONS).toContain("pending change");
        expect(MCP_INSTRUCTIONS).toContain("Never edit local copies");
        expect(MCP_INSTRUCTIONS.toLowerCase()).not.toContain("assistant");
    });
});
