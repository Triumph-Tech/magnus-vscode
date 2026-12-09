import { describe, expect, it } from "vitest";
import {
    catchUpCommitMessage,
    commitBody,
    developerCommitMessage,
    MAX_BODY_FILES,
    MAX_SUBJECT_LENGTH,
    scopeLabel,
    serverHost,
    summarizeBackup
} from "../core/backup/commitMessages";

const APP = "Mobile Apps/Sandbox - Jay/App - Jays Junkyard";
const target = { owner: "owner", repo: "repo", branch: "main", baseFolder: "x" };
const counts = (add: number, update: number, remove: number, conflicts: string[] = []): { add: unknown[]; update: unknown[]; remove: unknown[]; conflicts: { path: string }[] } => ({
    add: new Array(add).fill(0),
    update: new Array(update).fill(0),
    remove: new Array(remove).fill(0),
    conflicts: conflicts.map(path => ({ path }))
});

describe("commit subjects", () => {
    it("names the host, scope, units and files for the developer commit", () => {
        const files = [1, 2, 3, 4, 5, 6].map(n => ({ path: `${APP}/Pages/P${Math.ceil(n / 2)}/f${n}.lava`, kind: "changed" as const }));
        const message = developerCommitMessage({
            host: "rock.example.org",
            scope: "App - Jays Junkyard",
            files,
            units: { singular: "page", plural: "pages", keyOf: path => path.split("/")[4] ?? null }
        });

        expect(message.split("\n")[0]).toBe("Magnus push: App - Jays Junkyard (rock.example.org), 3 pages");
    });

    it("counts files only when no units are given", () => {
        const message = developerCommitMessage({ host: "h", scope: "S", files: [{ path: "a.lava", kind: "added" }] });

        expect(message.split("\n")[0]).toBe("Magnus push: S (h), 1 file");
    });

    it("names only the items the pushed files belong to", () => {
        const scopes = [
            { name: "Kitchen Sink", prefix: "Mobile Apps/Kitchen Sink", first: false },
            { name: "Rock Mobile", prefix: "Mobile Apps/Rock Mobile", first: false },
            { name: "Shortcodes", prefix: "Shortcodes", first: false }
        ];
        const message = developerCommitMessage({
            host: "example.org",
            scope: "Kitchen Sink and 2 more",
            files: [{ path: "Mobile Apps/Rock Mobile/Styles/styles.css", kind: "changed" }],
            scopes
        });

        expect(message.split("\n")[0]).toBe("Magnus push: Rock Mobile (example.org), 1 file");
    });

    it("shortens a long scope to keep the subject within the limit", () => {
        const message = developerCommitMessage({
            host: "rock.example.org",
            scope: "A very long application name that goes on and on and on forever",
            files: [{ path: "a.lava", kind: "changed" }, { path: "b.lava", kind: "changed" }]
        });
        const subject = message.split("\n")[0];

        expect(subject.length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH);
        expect(subject).toMatch(/^Magnus push: A very long.*… \(rock\.example\.org\), 2 files$/);
    });

    it("lists the catch-up counts, skipping zeros", () => {
        const files = [
            ...[1, 2, 3, 4].map(n => ({ path: `c${n}.lava`, kind: "changed" as const })),
            { path: "n.lava", kind: "added" as const }
        ];

        expect(catchUpCommitMessage({ host: "rock.example.org", files }).split("\n")[0])
            .toBe("Magnus catch-up: rock.example.org, 4 changed, 1 added");
        expect(catchUpCommitMessage({ host: "h", files: [{ path: "r", kind: "removed" }] }).split("\n")[0])
            .toBe("Magnus catch-up: h, 1 removed");
    });

    it("describes a catch-up that only updates the manifest", () => {
        expect(catchUpCommitMessage({ host: "h", files: [] })).toBe("Magnus catch-up: h, backup list updated\n");
    });

    it("names what was backed up, and calls a first run an initial backup", () => {
        const app = { name: "Rock Community", prefix: "Mobile Apps/Rock Community", first: true };
        const theme = { name: "Rock Theme", prefix: "Themes/Rock Theme", first: false };
        const added = [
            { path: "Mobile Apps/Rock Community/Pages/Home/Content.xaml", kind: "added" as const },
            { path: "Mobile Apps/Rock Community/Pages/About/Content.xaml", kind: "added" as const }
        ];

        expect(catchUpCommitMessage({ host: "rock.example.org", files: added, scopes: [app, theme] }).split("\n")[0])
            .toBe("Magnus initial backup: Rock Community (rock.example.org), 2 files");
        // New files in an item that was backed up before are a catch-up.
        expect(catchUpCommitMessage({ host: "rock.example.org", files: added, scopes: [{ ...app, first: false }] }).split("\n")[0])
            .toBe("Magnus catch-up: Rock Community (rock.example.org), 2 added");
        // A change alongside means it is not an initial backup, and both items are named.
        const mixed = [...added, { path: "Themes/Rock Theme/Styles/theme.css", kind: "changed" as const }];

        expect(catchUpCommitMessage({ host: "rock.example.org", files: mixed, scopes: [app, theme] }).split("\n")[0])
            .toBe("Magnus catch-up: Rock Community and 1 more (rock.example.org), 1 changed, 2 added");
        // A file outside every item leaves the older form.
        expect(catchUpCommitMessage({ host: "h", files: [{ path: "x.lava", kind: "added" }], scopes: [app] }).split("\n")[0])
            .toBe("Magnus catch-up: h, 1 added");
    });

    it("has no trailers", () => {
        const message = catchUpCommitMessage({ host: "h", files: [{ path: "a/b.lava", kind: "added" }] });

        expect(message).not.toMatch(/^[A-Za-z-]+: .+@/m);
        expect(message.endsWith("\n")).toBe(true);
    });
});

describe("commitBody", () => {
    it("groups files under the folder below what they share, with notes", () => {
        const body = commitBody([
            { path: `${APP}/Pages/Home/Content.lava`, kind: "changed", note: "Tighter header" },
            { path: `${APP}/Blocks/[Main] Content - Content/Content.lava`, kind: "added" },
            { path: `${APP}/Blocks/Old/Content.lava`, kind: "removed" }
        ]);

        expect(body).toBe([
            `${APP}/Blocks`,
            "- removed: Old/Content.lava",
            "- added: [Main] Content - Content/Content.lava",
            "",
            `${APP}/Pages`,
            "- changed: Home/Content.lava (Tighter header)"
        ].join("\n"));
    });

    it("keeps a note to one line", () => {
        expect(commitBody([{ path: "a/b.lava", kind: "changed", note: "line one\nline two" }])).toBe("a\n- changed: b.lava (line one line two)");
    });

    it("summarises beyond the line limit", () => {
        const files = Array.from({ length: MAX_BODY_FILES + 5 }, (_, i) => ({ path: `d/f${String(i).padStart(4, "0")}.lava`, kind: "added" as const }));

        expect(commitBody(files).endsWith("And 5 more files.")).toBe(true);
    });
});

describe("scopeLabel and serverHost", () => {
    it("names one root or the first and how many more", () => {
        expect(scopeLabel([["Mobile Apps", "App - Jays Junkyard"]])).toBe("App - Jays Junkyard");
        expect(scopeLabel([["A", "One"], ["B", "Two"], ["C", "Three"]])).toBe("One and 2 more");
        expect(scopeLabel([])).toBe("");
    });

    it("takes the host from a server URL", () => {
        expect(serverHost("https://Rock.Example.org/")).toBe("rock.example.org");
        expect(serverHost("rock.example.org:8443")).toBe("rock.example.org:8443");
    });
});

describe("summarizeBackup", () => {
    it("states adds and changes in one sentence", () => {
        expect(summarizeBackup(target, counts(312, 4, 0)))
            .toBe("Add 312 files and change 4 in owner/repo on branch main, under folder x.");
    });

    it("uses the singular for one file", () => {
        expect(summarizeBackup(target, counts(0, 1, 0))).toBe("Change 1 file in owner/repo on branch main, under folder x.");
    });

    it("says when the folder is the top of the repository", () => {
        expect(summarizeBackup({ ...target, baseFolder: "" }, counts(1, 0, 0)))
            .toBe("Add 1 file in owner/repo on branch main, at the top of the repository.");
    });

    it("explains removals and conflicts", () => {
        expect(summarizeBackup(target, counts(2, 1, 3, ["a.lava", "b.lava", "c.lava", "d.lava"]))).toBe(
            "Add 2 files, change 1 and remove 3 in owner/repo on branch main, under folder x. "
            + "The 3 files to remove were written by an earlier backup and are no longer on the server. "
            + "4 files already in the folder were not written by Magnus and differ from the server, so they will be left alone: a.lava, b.lava, c.lava and 1 more."
        );
    });

    it("says when there is nothing to change", () => {
        expect(summarizeBackup(target, counts(0, 0, 0, ["a.lava"]))).toBe(
            "Nothing to change in owner/repo on branch main, under folder x. "
            + "1 file already in the folder was not written by Magnus and differs from the server, so it will be left alone: a.lava."
        );
    });
});
