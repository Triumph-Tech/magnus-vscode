import { describe, expect, it } from "vitest";
import { planShellSetup, SETUP_MARKER } from "../core/shellSetup";

const HOME = "/Users/jay";
const BIN = "/Users/jay/.magnus/bin";
const base = { platform: "darwin", shell: "/bin/zsh", home: HOME, binDir: BIN, existing: {} as Record<string, string> };

describe("planShellSetup", () => {
    it("adds one line to .zshenv for zsh, creating the file", () => {
        expect(planShellSetup(base)).toEqual({
            kind: "edit-profiles",
            edits: [{ path: "/Users/jay/.zshenv", append: `${SETUP_MARKER}\nexport PATH="$HOME/.magnus/bin:$PATH"\n` }]
        });
    });

    it("keeps what is already in the file and separates the addition", () => {
        const plan = planShellSetup({ ...base, existing: { "/Users/jay/.zshenv": "export EDITOR=vim" } });

        expect(plan.kind === "edit-profiles" && plan.edits[0].append).toBe(`\n\n${SETUP_MARKER}\nexport PATH="$HOME/.magnus/bin:$PATH"\n`);
    });

    it("does nothing the second time", () => {
        const first = planShellSetup(base);
        if (first.kind !== "edit-profiles") { throw new Error("unreachable"); }

        expect(planShellSetup({ ...base, existing: { "/Users/jay/.zshenv": first.edits[0].append } }))
            .toEqual({ kind: "already-done", files: ["/Users/jay/.zshenv"] });
    });

    it("treats a Mac with no known shell as zsh", () => {
        const plan = planShellSetup({ ...base, shell: "" });

        expect(plan.kind === "edit-profiles" && plan.edits[0].path).toBe("/Users/jay/.zshenv");
    });

    it("covers both bash startup files when both exist, and only the missing one", () => {
        const plan = planShellSetup({
            ...base, shell: "/bin/bash",
            existing: { "/Users/jay/.bashrc": "# mine\n", "/Users/jay/.bash_profile": `export PATH="$HOME/.magnus/bin:$PATH"\n` }
        });

        expect(plan).toEqual({
            kind: "edit-profiles",
            edits: [{ path: "/Users/jay/.bashrc", append: `\n${SETUP_MARKER}\nexport PATH="$HOME/.magnus/bin:$PATH"\n` }]
        });
    });

    it("creates the usual bash file for the platform when none exists", () => {
        const mac = planShellSetup({ ...base, shell: "/bin/bash" });
        const linux = planShellSetup({ ...base, platform: "linux", shell: "/bin/bash", home: "/home/jay", binDir: "/home/jay/.magnus/bin" });

        expect(mac.kind === "edit-profiles" && mac.edits[0].path).toBe("/Users/jay/.bash_profile");
        expect(linux.kind === "edit-profiles" && linux.edits[0].path).toBe("/home/jay/.bashrc");
    });

    it("uses fish syntax in its own file for fish", () => {
        expect(planShellSetup({ ...base, shell: "/opt/homebrew/bin/fish" })).toEqual({
            kind: "edit-profiles",
            edits: [{ path: "/Users/jay/.config/fish/conf.d/magnus.fish", append: `${SETUP_MARKER}\nset -gx PATH "$HOME/.magnus/bin" $PATH\n` }]
        });
    });

    it("falls back to .profile for another shell", () => {
        const plan = planShellSetup({ ...base, platform: "linux", shell: "/bin/dash" });

        expect(plan.kind === "edit-profiles" && plan.edits[0].path).toBe("/Users/jay/.profile");
    });

    it("writes the full folder when it is outside the home folder", () => {
        const plan = planShellSetup({ ...base, binDir: "/opt/magnus/bin" });

        expect(plan.kind === "edit-profiles" && plan.edits[0].append).toContain(`export PATH="/opt/magnus/bin:$PATH"`);
    });

    it("leaves Windows to the user's path setting", () => {
        expect(planShellSetup({ ...base, platform: "win32", binDir: "C:\\Users\\jay\\.magnus\\bin" }))
            .toEqual({ kind: "windows-user-path", binDir: "C:\\Users\\jay\\.magnus\\bin" });
    });
});
