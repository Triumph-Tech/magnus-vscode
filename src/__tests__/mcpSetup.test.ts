import { describe, expect, it } from "vitest";
import { agentSetupText, mcpLaunch } from "../core/mcpSetup";

describe("mcpLaunch", () => {
    it("starts the magnus command in the bin folder on Mac and Linux", () => {
        expect(mcpLaunch({ platform: "darwin", binDir: "/Users/pat/.magnus/bin" }))
            .toEqual({ command: "/Users/pat/.magnus/bin/magnus", args: ["mcp"] });
        expect(mcpLaunch({ platform: "linux", binDir: "/home/pat/.magnus/bin/" }))
            .toEqual({ command: "/home/pat/.magnus/bin/magnus", args: ["mcp"] });
    });

    it("starts magnus.cmd through cmd on Windows", () => {
        expect(mcpLaunch({ platform: "win32", binDir: "C:\\Users\\Pat Lee\\.magnus\\bin" }))
            .toEqual({ command: "cmd", args: ["/c", "C:\\Users\\Pat Lee\\.magnus\\bin\\magnus.cmd", "mcp"] });
    });

    it("passes MAGNUS_HOME on only when it is set", () => {
        expect(mcpLaunch({ platform: "linux", binDir: "/data/magnus/bin", magnusHome: "/data/magnus" }).env)
            .toEqual({ MAGNUS_HOME: "/data/magnus" });
        expect(mcpLaunch({ platform: "linux", binDir: "/home/pat/.magnus/bin", magnusHome: " " }).env).toBeUndefined();
    });
});

describe("agentSetupText", () => {
    it("is one sentence and the standard entry, on Mac and Linux", () => {
        expect(agentSetupText({ platform: "darwin", binDir: "/Users/pat/.magnus/bin" })).toBe([
            "Add this MCP server:",
            "{",
            "  \"mcpServers\": {",
            "    \"magnus\": {",
            "      \"command\": \"/Users/pat/.magnus/bin/magnus\",",
            "      \"args\": [",
            "        \"mcp\"",
            "      ]",
            "    }",
            "  }",
            "}",
            ""
        ].join("\n"));
    });

    it("escapes Windows paths so the JSON reads back to the real path", () => {
        const text = agentSetupText({ platform: "win32", binDir: "C:\\Users\\Pat Lee\\.magnus\\bin" });

        expect(text).toContain("\"C:\\\\Users\\\\Pat Lee\\\\.magnus\\\\bin\\\\magnus.cmd\"");

        const entry = JSON.parse(text.substring(text.indexOf("{")));

        expect(entry.mcpServers.magnus).toEqual({ command: "cmd", args: ["/c", "C:\\Users\\Pat Lee\\.magnus\\bin\\magnus.cmd", "mcp"] });
    });

    it("includes MAGNUS_HOME when the store was moved", () => {
        const text = agentSetupText({ platform: "linux", binDir: "/data/magnus/bin", magnusHome: "/data/magnus" });

        expect(JSON.parse(text.substring(text.indexOf("{"))).mcpServers.magnus.env).toEqual({ MAGNUS_HOME: "/data/magnus" });
    });
});
