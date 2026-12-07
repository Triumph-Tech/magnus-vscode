import { join } from "path";
import { describe, expect, it } from "vitest";
import {
    agentInstructions, AGENTS_MARKER, agentsFileContent, INSTRUCTIONS_END, INSTRUCTIONS_START, instructionsSection, instructionsSectionBody,
    instructionsTarget, planAgentsFile, planAssistantFolder, planInstructions, sameFolder, TERMINAL_REQUEST_TTL_MS, terminalRequestAction
} from "../core/assistantFolder";

const HOME = "/Users/jay";
const NOW = Date.parse("2026-12-04T19:00:00.000Z");

describe("planAssistantFolder", () => {
    it("uses the folder already open and offers nothing else", () => {
        expect(planAssistantFolder(["/work/site", "/work/other"], HOME, true)).toEqual({ kind: "use-open-folder", folder: "/work/site" });
    });

    it("offers Documents/Magnus when no folder is open", () => {
        expect(planAssistantFolder([], HOME, true)).toEqual({
            kind: "offer-folder", suggested: join(HOME, "Documents", "Magnus"), label: "Use Documents/Magnus"
        });
    });

    it("falls back to a Magnus folder in the home folder when there is no Documents folder", () => {
        expect(planAssistantFolder([], HOME, false)).toEqual({
            kind: "offer-folder", suggested: join(HOME, "Magnus"), label: "Use Magnus in My Home Folder"
        });
    });
});

describe("planAgentsFile", () => {
    it("writes the note when there is none", () => {
        expect(planAgentsFile(null)).toEqual({ kind: "write", reason: "new", content: agentsFileContent() });
    });

    it("never touches a file that someone else wrote", () => {
        expect(planAgentsFile("# My own notes\n")).toEqual({ kind: "keep", reason: "not-ours" });
        expect(planAgentsFile("")).toEqual({ kind: "keep", reason: "not-ours" });
    });

    it("refreshes our own note when it is out of date, and leaves it when it is current", () => {
        expect(planAgentsFile(`${AGENTS_MARKER}\n\nold wording\n`)).toEqual({ kind: "write", reason: "refresh", content: agentsFileContent() });
        expect(planAgentsFile(agentsFileContent())).toEqual({ kind: "keep", reason: "current" });
    });

    it("tells the agent how to start, that nothing goes live alone, and not to keep copies", () => {
        const content = agentsFileContent();

        expect(content.startsWith(AGENTS_MARKER)).toBe(true);
        expect(content).toContain("`magnus help agents`");
        expect(content).toContain("not live until the person approves them in VS Code");
        expect(content).toContain("Do not save working copies of server files in this folder");
        expect(content).toContain("Never edit local copies of server files, even if this folder has files with the same names, because they can be out of date.");
        expect(content).toContain("Always read and change server content through the `magnus` command.");
        expect(content).not.toMatch(/claude|copilot|cursor|chatgpt|codex/i);
        expect(content).not.toMatch(/assistant/i);
        expect(content).not.toMatch(/\u2014|--/);
    });
});

describe("sameFolder", () => {
    it("ignores a trailing slash", () => {
        expect(sameFolder("/Users/jay/Magnus/", "/Users/jay/Magnus", "linux")).toBe(true);
    });

    it("ignores case on Mac and Windows only", () => {
        expect(sameFolder("/Users/Jay/magnus", "/Users/jay/Magnus", "darwin")).toBe(true);
        expect(sameFolder("C:\\Users\\Jay\\Magnus", "c:/users/jay/magnus", "win32")).toBe(true);
        expect(sameFolder("/home/Jay/magnus", "/home/jay/Magnus", "linux")).toBe(false);
    });
});

describe("terminalRequestAction", () => {
    const request = { folder: "/Users/jay/Documents/Magnus", at: NOW };

    it("does nothing when no terminal was asked for", () => {
        expect(terminalRequestAction(undefined, ["/x"], NOW, "darwin")).toBe("none");
    });

    it("opens the terminal in the window that opened the folder", () => {
        expect(terminalRequestAction(request, ["/Users/jay/Documents/Magnus/"], NOW + 5000, "darwin")).toBe("open");
    });

    it("leaves the request for another window that may still be opening it", () => {
        expect(terminalRequestAction(request, ["/work/site"], NOW + 5000, "darwin")).toBe("keep");
        expect(terminalRequestAction(request, [], NOW + 5000, "darwin")).toBe("keep");
    });

    it("forgets a request that is old or not one", () => {
        expect(terminalRequestAction(request, [request.folder], NOW + TERMINAL_REQUEST_TTL_MS + 1, "darwin")).toBe("forget");
        expect(terminalRequestAction("garbage", [request.folder], NOW, "darwin")).toBe("forget");
        expect(terminalRequestAction({ folder: 3, at: NOW }, [request.folder], NOW, "darwin")).toBe("forget");
    });
});

describe("agentInstructions", () => {
    it("says how to start, to use magnus for everything, never to edit local copies, and that nothing goes live alone", () => {
        const text = agentInstructions();

        expect(text).toContain("run `magnus help agents`");
        expect(text).toContain("Always read and change server content through the `magnus` command.");
        expect(text).toContain("Never edit local copies of server files, even if this folder has files with the same names, because they can be out of date.");
        expect(text).toContain("not live until I approve them in VS Code");
        expect(text).not.toMatch(/\u2014|--|assistant/i);
    });
});

describe("instructionsTarget", () => {
    it("creates AGENTS.md when there is no notes file", () => {
        expect(instructionsTarget({ agents: false, claude: false })).toEqual({ fileName: "AGENTS.md", create: true });
    });

    it("uses AGENTS.md when it is the only one", () => {
        expect(instructionsTarget({ agents: true, claude: false })).toEqual({ fileName: "AGENTS.md", create: false });
    });

    it("uses CLAUDE.md when it is the only one", () => {
        expect(instructionsTarget({ agents: false, claude: true })).toEqual({ fileName: "CLAUDE.md", create: false });
    });

    it("prefers AGENTS.md when both exist", () => {
        expect(instructionsTarget({ agents: true, claude: true })).toEqual({ fileName: "AGENTS.md", create: false });
    });
});

describe("planInstructions", () => {
    const section = instructionsSection();

    it("writes the section as a new file", () => {
        expect(planInstructions(null)).toEqual({ kind: "create", content: `${section}\n` });
        expect(planInstructions("")).toEqual({ kind: "create", content: `${section}\n` });
    });

    it("has a Magnus heading, the rules, and Markdown comment markers rather than HTML comments", () => {
        const body = instructionsSectionBody().join("\n");

        expect(instructionsSectionBody()[0]).toBe("## Magnus");
        expect(body).toContain("run `magnus help agents`");
        expect(body).toContain("Never edit local copies of server files");
        expect(body).toContain("Always read and change server content through the `magnus` command.");
        expect(body).toContain("not live until the person approves them in VS Code");
        expect(section.startsWith(`${INSTRUCTIONS_START}\n`)).toBe(true);
        expect(section.endsWith(`\n${INSTRUCTIONS_END}`)).toBe(true);
        expect(INSTRUCTIONS_START).toMatch(/^\[\/\/\]: # \(magnus-instructions-start[^()]*\)$/);
        expect(INSTRUCTIONS_END).toBe("[//]: # (magnus-instructions-end)");
        expect(section).not.toContain("<!--");
        expect(section).not.toMatch(/\u2014|--/);
    });

    it("appends after a blank line, keeping everything already there", () => {
        expect(planInstructions("# Notes\n\nKeep this.\n")).toEqual({ kind: "append", content: `# Notes\n\nKeep this.\n\n${section}\n` });
    });

    it("adds the missing line break when the file does not end with one", () => {
        expect(planInstructions("# Notes")).toEqual({ kind: "append", content: `# Notes\n\n${section}\n` });
    });

    it("does not add a second blank line when there already is one", () => {
        expect(planInstructions("# Notes\n\n")).toEqual({ kind: "append", content: `# Notes\n\n${section}\n` });
    });

    it("replaces only what is between the markers, leaving text before and after untouched", () => {
        const before = "# Team notes\n\nUse tabs.\n\n";
        const after = "\n\n## Later section\nStill here.";
        const old = `${INSTRUCTIONS_START}\n## Magnus\nOld wording.\n${INSTRUCTIONS_END}`;
        const plan = planInstructions(`${before}${old}${after}`);

        expect(plan).toEqual({ kind: "replace", content: `${before}${section}${after}` });
    });

    it("recognizes an older start line with different wording", () => {
        const plan = planInstructions(`Top\n\n[//]: # (magnus-instructions-start)\nold\n${INSTRUCTIONS_END}\n`);

        expect(plan).toEqual({ kind: "replace", content: `Top\n\n${section}\n` });
    });

    it("is safe to run again: a current section is left as it is", () => {
        const once = planInstructions("# Notes\n");

        expect(once.kind).toBe("append");
        expect(planInstructions((once as { content: string }).content)).toEqual({ kind: "unchanged" });
    });

    it("keeps Windows line endings", () => {
        const plan = planInstructions("# Notes\r\nKeep.\r\n");

        expect(plan).toEqual({ kind: "append", content: `# Notes\r\nKeep.\r\n\r\n${instructionsSection("\r\n")}\r\n` });
        expect(planInstructions((plan as { content: string }).content)).toEqual({ kind: "unchanged" });
    });

    it("refuses to guess when the end line is missing", () => {
        expect(planInstructions(`# Notes\n\n${INSTRUCTIONS_START}\nstuff\n`)).toEqual({ kind: "broken" });
    });

    it("ignores marker text that is not at the start of a line", () => {
        const text = `Write \`${INSTRUCTIONS_START}\` to start.\n`;

        expect(planInstructions(text)).toEqual({ kind: "append", content: `${text}\n${section}\n` });
    });
});
