/**
 * Making the `magnus` command available everywhere on this computer.
 *
 * VS Code's own terminals get the command from the extension. Anything started
 * outside VS Code, such as an AI assistant's own app, only finds it if the
 * user's shell knows where it is. This plans the one line that needs adding to
 * the shell's startup file, without touching disk, so the plan can be tested.
 */

export const SETUP_MARKER = "# Added by the Magnus VS Code extension, so AI assistants can use the magnus command";

export type ShellSetupInput = {
    platform: string;
    /** The user's login shell, such as `/bin/zsh`. May be empty. */
    shell: string;
    home: string;
    binDir: string;
    /** Current text of each startup file that exists, keyed by absolute path. */
    existing: Record<string, string>;
};

export type ProfileEdit = {
    path: string;
    /** Text to add to the end of the file. */
    append: string;
};

export type ShellSetupPlan =
    /** Windows keeps the search path in the user's settings, not in a file. */
    | { kind: "windows-user-path"; binDir: string }
    /** Every startup file already has the line. */
    | { kind: "already-done"; files: string[] }
    | { kind: "edit-profiles"; edits: ProfileEdit[] };

function join(home: string, name: string): string {
    return `${home.replace(/\/+$/, "")}/${name}`;
}

/** Write the folder relative to `$HOME` when it is inside it, so the line survives a moved home. */
function shellPath(home: string, binDir: string): string {
    const base = home.replace(/\/+$/, "");

    return binDir.startsWith(`${base}/`) ? `$HOME${binDir.substring(base.length)}` : binDir;
}

function targetFiles(input: ShellSetupInput): { path: string; line: string }[] {
    const shell = input.shell.substring(input.shell.lastIndexOf("/") + 1);
    const folder = shellPath(input.home, input.binDir);
    const exportLine = `export PATH="${folder}:$PATH"`;
    const has = (name: string): boolean => join(input.home, name) in input.existing;

    if (shell === "fish") {
        return [{ path: join(input.home, ".config/fish/conf.d/magnus.fish"), line: `set -gx PATH "${folder}" $PATH` }];
    }

    if (shell === "bash") {
        // An interactive bash reads .bashrc; a login bash reads .bash_profile.
        // Use whichever exist, so both kinds of terminal find the command.
        const names = [".bashrc", ".bash_profile"].filter(has);

        if (names.length === 0) {
            names.push(input.platform === "darwin" ? ".bash_profile" : ".bashrc");
        }

        return names.map(name => ({ path: join(input.home, name), line: exportLine }));
    }

    if (shell === "zsh" || (shell === "" && input.platform === "darwin")) {
        // .zshenv is the one file every zsh reads, including the plain
        // `zsh -c` an assistant uses to run a command.
        return [{ path: join(input.home, ".zshenv"), line: exportLine }];
    }

    return [{ path: join(input.home, ".profile"), line: exportLine }];
}

export function planShellSetup(input: ShellSetupInput): ShellSetupPlan {
    if (input.platform === "win32") {
        return { kind: "windows-user-path", binDir: input.binDir };
    }

    const targets = targetFiles(input);
    const folder = shellPath(input.home, input.binDir);
    const edits: ProfileEdit[] = [];

    for (const target of targets) {
        const current = input.existing[target.path] ?? "";

        // Already there, however it was written.
        if (current.includes(folder) || current.includes(input.binDir)) {
            continue;
        }

        const gap = current === "" ? "" : current.endsWith("\n") ? "\n" : "\n\n";

        edits.push({ path: target.path, append: `${gap}${SETUP_MARKER}\n${target.line}\n` });
    }

    return edits.length === 0
        ? { kind: "already-done", files: targets.map(t => t.path) }
        : { kind: "edit-profiles", edits };
}

/** Every file the plan might read, so the caller knows what to load first. */
export function candidateProfiles(home: string): string[] {
    return [".zshenv", ".bashrc", ".bash_profile", ".profile", ".config/fish/conf.d/magnus.fish"].map(name => join(home, name));
}

/**
 * The two small files that start the `magnus` command: one for Mac and Linux,
 * one for Windows. Each runs the bundled command on Node when there is one,
 * and on the runtime VS Code ships otherwise.
 *
 * The Windows file keeps `%*` out of any bracketed block, where an argument
 * holding a bracket would end the block early, and uses `setlocal` so the
 * variable it sets does not stay behind in the person's terminal.
 */
export function commandShims(cli: string, runtime: string): { unixShim: string; windowsShim: string } {
    const forBatch = (path: string): string => path.replace(/%/g, "%%");
    const unixShim = [
        "#!/bin/sh",
        "# Written by the Magnus extension each time VS Code starts.",
        "if command -v node >/dev/null 2>&1; then",
        `  exec node "${cli}" "$@"`,
        "fi",
        `ELECTRON_RUN_AS_NODE=1 exec "${runtime}" "${cli}" "$@"`,
        ""
    ].join("\n");
    const windowsShim = [
        "@echo off",
        "rem Written by the Magnus extension each time VS Code starts.",
        "setlocal",
        "where node >nul 2>nul",
        "if errorlevel 1 goto noNode",
        `node "${forBatch(cli)}" %*`,
        "exit /b %ERRORLEVEL%",
        ":noNode",
        "set ELECTRON_RUN_AS_NODE=1",
        `"${forBatch(runtime)}" "${forBatch(cli)}" %*`,
        "exit /b %ERRORLEVEL%",
        ""
    ].join("\r\n");

    return { unixShim, windowsShim };
}
