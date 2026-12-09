/**
 * `magnus mcp`: the Model Context Protocol over standard input and output.
 *
 * Reads one JSON-RPC message per line and writes one reply per line. Only
 * protocol messages go to standard output; anything else goes to standard
 * error. Exits when the client closes standard input.
 */

import { readFileSync } from "fs";
import { join } from "path";
import * as readline from "readline";
import { createMcpSession } from "../core/mcpProtocol";
import { PendingStore } from "../core/pendingStore";
import { MCP_INSTRUCTIONS } from "./help";
import { magnusMcpTools } from "./mcpTools";

/** The extension's version, read from the package.json beside the bundle. */
function magnusVersion(): string {
    try {
        const value = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version?: unknown };

        return typeof value.version === "string" ? value.version : "0.0.0";
    }
    catch {
        return "0.0.0";
    }
}

export function serveMcp(): Promise<number> {
    const session = createMcpSession({
        name: "magnus",
        version: magnusVersion(),
        instructions: MCP_INSTRUCTIONS,
        tools: magnusMcpTools({ store: new PendingStore(), cwd: process.cwd(), now: () => new Date() })
    });

    const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
    const running = new Set<Promise<void>>();

    return new Promise(resolve => {
        lines.on("line", line => {
            // Requests run side by side; each reply is written as one whole line when it is ready.
            const work = session.handleLine(line).then(
                reply => {
                    if (reply !== null) {
                        process.stdout.write(`${reply}\n`);
                    }
                },
                error => {
                    process.stderr.write(`magnus mcp: ${error instanceof Error ? error.message : String(error)}\n`);
                }
            ).finally(() => running.delete(work));

            running.add(work);
        });

        lines.on("close", () => {
            Promise.all(running).then(() => resolve(0));
        });
    });
}
