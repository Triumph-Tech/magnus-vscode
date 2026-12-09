/**
 * How an AI agent starts `magnus mcp`, as pure functions.
 *
 * Magnus never writes into any agent's own settings. It offers one standard
 * entry that any agent, or a person, can add: start the `magnus` command in
 * the store's `bin` folder with the argument `mcp`. VS Code's own agent gets
 * the same entry through VS Code's API.
 */

export type McpLaunch = {
    command: string;
    args: string[];
    /** Only when the store is not in its usual place, so the agent finds it. */
    env?: Record<string, string>;
};

export type McpLaunchInput = {
    platform: string;
    /** The store's `bin` folder, where the extension writes the `magnus` command. */
    binDir: string;
    /** `MAGNUS_HOME` when it is set, so an agent started elsewhere uses the same store. */
    magnusHome?: string;
};

function joinFor(platform: string, folder: string, name: string): string {
    const separator = platform === "win32" ? "\\" : "/";

    return `${folder.replace(/[\\/]+$/, "")}${separator}${name}`;
}

/**
 * The command that starts `magnus mcp`. On Windows the command is a `.cmd`
 * file, which a program can only start through the Windows command
 * interpreter, so it is wrapped in `cmd /c`.
 */
export function mcpLaunch(input: McpLaunchInput): McpLaunch {
    const env = input.magnusHome && input.magnusHome.trim() !== "" ? { env: { MAGNUS_HOME: input.magnusHome } } : {};

    if (input.platform === "win32") {
        return { command: "cmd", args: ["/c", joinFor(input.platform, input.binDir, "magnus.cmd"), "mcp"], ...env };
    }

    return { command: joinFor(input.platform, input.binDir, "magnus"), args: ["mcp"], ...env };
}

/** The text "Copy Setup for AI Agents" puts on the clipboard: one sentence and the standard entry. */
export function agentSetupText(input: McpLaunchInput): string {
    const entry = { mcpServers: { magnus: mcpLaunch(input) } };

    return `Add this MCP server:\n${JSON.stringify(entry, null, 2)}\n`;
}
