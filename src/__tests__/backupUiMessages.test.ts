import { describe, expect, it } from "vitest";
import {
    backgroundCommittedStatus,
    backgroundFailingMessage,
    backgroundRecoveredStatus,
    backupErrorMessage,
    checkBusyStatus,
    commitWebUrl,
    committedMessage,
    confirmationDetail,
    confirmationQuestion,
    conflictsMessage,
    emptyRepositoryMessage,
    gitHubErrorMessage,
    listPaths,
    needsReviewMessage,
    otherServerMessage,
    rootMissingMessage,
    stopConfirmation
} from "../core/backup/backupMessages";
import { BackupCancelled, BackupReadError } from "../core/backup/backupSource";
import { GitHubError } from "../core/backup/gitHubClient";
import type { BackupResult } from "../core/backup/runBackup";
import * as messages from "../core/backup/backupMessages";

const TARGET = { owner: "example", repo: "rock-backup", branch: "main", baseFolder: "example.org" };
const NOW = new Date("2026-12-04T10:00:00Z");

describe("messages for people", () => {
    it("never use em dashes or double hyphens", () => {
        const texts: string[] = (Object.values(messages) as unknown[]).filter((v): v is string => typeof v === "string");
        const plan = { remove: [{ path: "a", contentUrl: "u" }], conflicts: [{ path: "b", contentUrl: "u", serverSha: "1", repoSha: "2" }] };

        texts.push(
            confirmationDetail("Summary.", plan),
            conflictsMessage(TARGET, plan.conflicts),
            needsReviewMessage("https://rock.example.org", plan),
            otherServerMessage(TARGET, "https://other.org"),
            rootMissingMessage("https://rock.example.org", ["Mobile Apps", "Main App"]),
            stopConfirmation(["Mobile Apps", "Main App"], TARGET),
            backgroundCommittedStatus("https://rock.example.org", committedFixture([{ added: 1, changed: 1, removed: 0 }]))!,
            backgroundFailingMessage("https://rock.example.org", "The server refused the request (403).", NOW),
            backgroundRecoveredStatus("https://rock.example.org"),
            checkBusyStatus("https://rock.example.org"),
            ...(["unauthorized", "forbidden", "rejected", "not-found", "conflict", "rate-limited", "network", "not-fast-forward", "server"] as const)
                .map(kind => gitHubErrorMessage(new GitHubError(kind, "x", null, "Some message."), TARGET, NOW))
        );

        for (const text of texts) {
            expect(text).not.toMatch(/\u2014|-{2}/);
        }
    });
});

describe("gitHubErrorMessage", () => {
    it("says what to do for each kind of failure", () => {
        expect(gitHubErrorMessage(new GitHubError("unauthorized", "x", 401), TARGET)).toContain("Sign out of GitHub from the Accounts menu");
        expect(gitHubErrorMessage(new GitHubError("network", "x"), TARGET)).toBe("Magnus could not reach GitHub. Check your internet connection and try again.");
        expect(gitHubErrorMessage(new GitHubError("not-found", "x", 404), TARGET)).toBe(
            "GitHub could not find example/rock-backup or its branch main. Check that both still exist and that your GitHub account can see them, or choose another place with Change Where Backups Go."
        );
    });

    it("includes GitHub's own words when it refuses a commit", () => {
        expect(gitHubErrorMessage(new GitHubError("forbidden", "x", 403, "Resource not accessible by integration."), TARGET)).toBe(
            "GitHub refused the backup. Check that your GitHub account can push to example/rock-backup and that the branch main accepts direct commits. GitHub said: Resource not accessible by integration."
        );
        expect(gitHubErrorMessage(new GitHubError("rejected", "x", 422, "Changes must be made through a pull request."), TARGET)).toContain(
            "The branch may have rules that block direct commits. Pick another branch with Change Where Backups Go, or ask the repository owner to allow it. GitHub said: Changes must be made through a pull request."
        );
    });

    it("says when to try again after a rate limit", () => {
        const error = new GitHubError("rate-limited", "x", 403, null, new Date(NOW.getTime() + 125000));

        expect(gitHubErrorMessage(error, TARGET, NOW)).toBe("GitHub is limiting requests right now. Try the backup again in about 3 minutes.");
        expect(gitHubErrorMessage(new GitHubError("rate-limited", "x", 403, null, new Date(NOW.getTime() + 1000)), TARGET, NOW)).toContain("about 1 minute.");
    });

    it("recognises an empty repository", () => {
        expect(gitHubErrorMessage(new GitHubError("conflict", "x", 409, "Git Repository is empty."), TARGET)).toBe(emptyRepositoryMessage("example", "rock-backup"));
    });
});

describe("backupErrorMessage", () => {
    it("adds that nothing changed in the repository", () => {
        expect(backupErrorMessage(new GitHubError("network", "x"), TARGET)).toBe(
            "Magnus could not reach GitHub. Check your internet connection and try again. Nothing was changed in the repository."
        );
        expect(backupErrorMessage(new Error("Unexpected response received from server."), TARGET)).toBe(
            "The backup did not finish: Unexpected response received from server. Nothing was changed in the repository."
        );
    });

    it("passes a read failure and a cancel through as they are", () => {
        const read = new BackupReadError("Mobile Apps / Main App / Home", new Error("Requested resource was not found."));

        expect(backupErrorMessage(read, TARGET)).toBe(read.message);
        expect(backupErrorMessage(new BackupCancelled(), TARGET)).toBe("The backup was cancelled. Nothing was changed in the repository.");
    });
});

describe("confirmation", () => {
    it("asks about the item and the repository", () => {
        expect(confirmationQuestion(TARGET, "Main App")).toBe("Back up Main App to example/rock-backup?");
        expect(confirmationQuestion(TARGET, "")).toBe("Back up to example/rock-backup?");
    });

    it("lists the first few files to remove and to leave alone", () => {
        const remove = ["a", "b", "c", "d", "e", "f", "g"].map(path => ({ path, contentUrl: path }));
        const conflicts = [{ path: "mine.lava", contentUrl: "u", serverSha: "1", repoSha: "2" }];

        expect(confirmationDetail("Remove 7 files.", { remove, conflicts })).toBe(
            "Remove 7 files.\n\nFiles to remove from the repository:\n  a\n  b\n  c\n  d\n  e\n  and 2 more files\n\nFiles left alone:\n  mine.lava"
        );
        expect(confirmationDetail("Add 1 file.", { remove: [], conflicts: [] })).toBe("Add 1 file.");
    });

    it("counts the rest in words", () => {
        expect(listPaths(["a", "b"], 1)).toBe("  a\n  and 1 more file");
    });
});

function committedFixture(commits: { added: number; changed: number; removed: number }[]): Extract<BackupResult, { outcome: "committed" }> {
    return {
        outcome: "committed",
        commits: commits.map((c, i) => ({ sha: `s${i}`, kind: "catch-up", message: "m", ...c })),
        consumed: [],
        conflicts: [],
        disambiguated: [],
        plan: { add: [], update: [], remove: [], unchanged: 0, adopted: [], conflicts: [], dropped: [], manifest: { version: 1, server: "s", files: {} } },
        summary: "",
        filesRead: 0,
        filesSkipped: 0,
        hashMismatches: 0
    };
}

describe("after a background check", () => {
    it("counts the changes it committed, with the server's name", () => {
        expect(backgroundCommittedStatus("https://rock.example.org", committedFixture([{ added: 1, changed: 2, removed: 0 }]))).toBe("Backed up 3 changes from rock.example.org.");
        expect(backgroundCommittedStatus("https://rock.example.org", committedFixture([{ added: 0, changed: 1, removed: 0 }]))).toBe("Backed up 1 change from rock.example.org.");
    });

    it("says nothing when only the backup's own list changed", () => {
        expect(backgroundCommittedStatus("https://rock.example.org", committedFixture([{ added: 0, changed: 0, removed: 0 }]))).toBeUndefined();
    });

    it("says in plain words that the checks failed and will keep retrying, with when it began", () => {
        expect(backgroundFailingMessage("https://rock.example.org", "The server refused the request (403).", NOW, () => "9:05 AM")).toBe(
            "Magnus could not check rock.example.org for backup changes. The server refused the request (403). Backups will keep retrying. The first failed check was at 9:05 AM."
        );
        expect(backgroundFailingMessage("https://rock.example.org", "The server could not be reached", null)).toBe(
            "Magnus could not check rock.example.org for backup changes. The server could not be reached. Backups will keep retrying."
        );
    });

    it("never sends the person to the Command Palette", () => {
        expect(backgroundFailingMessage("https://rock.example.org", "x", NOW)).not.toMatch(/Command Palette/);
    });

    it("says in the status bar when the server answers again", () => {
        expect(backgroundRecoveredStatus("https://rock.example.org")).toBe("Magnus reached rock.example.org again. Backup checks are back to normal.");
        expect(checkBusyStatus("https://rock.example.org")).toBe("A backup of rock.example.org is already running. Try again when it finishes.");
    });
});

describe("after a run", () => {
    const committed = committedFixture;

    it("adds up both commits", () => {
        expect(committedMessage(TARGET, committed([{ added: 1, changed: 2, removed: 0 }, { added: 3, changed: 0, removed: 1 }]))).toBe(
            "Backed up to example/rock-backup on branch main: 4 added, 2 changed, 1 removed."
        );
    });

    it("explains a commit that only updated the list of files", () => {
        expect(committedMessage(TARGET, committed([{ added: 0, changed: 0, removed: 0 }]))).toBe(
            "Backed up to example/rock-backup on branch main. The backup's list of files was updated."
        );
    });

    it("links to the commit on github.com", () => {
        expect(commitWebUrl(TARGET, "abc123")).toBe("https://github.com/example/rock-backup/commit/abc123");
    });

    it("explains files left alone and how to hand them over", () => {
        expect(conflictsMessage(TARGET, [{ path: "Mobile Apps/Main App/Home.xaml" }])).toBe(
            "Magnus left 1 file in example/rock-backup alone because Magnus did not write it and it differs from the server: Mobile Apps/Main App/Home.xaml. Rename or remove it in the repository, and the next backup will take over."
        );
        expect(conflictsMessage(TARGET, ["a", "b", "c", "d"].map(path => ({ path })))).toContain("a, b, c and 1 more. Rename or remove them");
    });

    it("names the other server and the way out", () => {
        expect(otherServerMessage(TARGET, "https://rock.other.org")).toBe(
            "The backup did not run. The folder example.org in example/rock-backup already holds the backup of another server, rock.other.org. Choose a different folder with Change Where Backups Go."
        );
        expect(otherServerMessage({ ...TARGET, baseFolder: "" }, "https://rock.other.org")).toContain("The top of example/rock-backup already holds");
    });

    it("says why an automatic run waits for review", () => {
        expect(needsReviewMessage("https://rock.example.org", { remove: [{ path: "a", contentUrl: "u" }], conflicts: [] })).toBe(
            "The automatic backup of rock.example.org was not committed because 1 file would be removed. Review it before it goes ahead."
        );
    });

    it("says that stopping deletes nothing", () => {
        expect(stopConfirmation(["Mobile Apps", "Main App"], TARGET)).toBe(
            "Stop backing up Main App? Nothing is deleted from example/rock-backup. The files already backed up stay there, and Magnus stops updating them."
        );
    });
});
