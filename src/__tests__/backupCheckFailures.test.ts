import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
    appendCheckLog,
    CHECK_LOG_LIMIT,
    checkLogEntry,
    checkLogLine,
    describeCheckFailure,
    ICheckLogEntry,
    parseCheckLog,
    serializeCheckLog
} from "../core/backup/checkFailures";
import { FORBIDDEN_SIGN_IN_GAP_MS, maySignInAfterForbidden } from "../core/backup/forbiddenRetry";
import { GitHubError } from "../core/backup/gitHubClient";
import { PendingStore } from "../core/pendingStore";
import { MagnusHttpError } from "../httpErrors";

const NOW = new Date("2026-12-08T07:30:00Z");

function codeError(code: string, message = `connect ${code}`): Error {
    return Object.assign(new Error(message), { code });
}

describe("describing a failed check", () => {
    it("calls 401 and 403 from the server a refusal, with the status", () => {
        expect(describeCheckFailure(new MagnusHttpError(403, "Server has denied you access to this resource.", "u"))).toEqual({
            kind: "refused",
            status: 403,
            reason: "The server refused the request (403).",
            message: "Server has denied you access to this resource."
        });
        expect(describeCheckFailure(new MagnusHttpError(401, "x")).kind).toBe("refused");
    });

    it("keeps other statuses from the server", () => {
        expect(describeCheckFailure(new MagnusHttpError(502, "Unexpected response received from server."))).toMatchObject({
            kind: "http-error",
            status: 502,
            reason: "The server answered with an error (502)."
        });
    });

    it("tells network, timeout and name lookup failures apart", () => {
        expect(describeCheckFailure(codeError("ENOTFOUND"))).toMatchObject({ kind: "dns", status: null, reason: "The server's name could not be found on this network." });
        expect(describeCheckFailure(codeError("EAI_AGAIN")).kind).toBe("dns");
        expect(describeCheckFailure(codeError("ECONNABORTED", "timeout of 60000ms exceeded"))).toMatchObject({ kind: "timeout", reason: "The server did not answer in time." });
        expect(describeCheckFailure(codeError("ETIMEDOUT")).kind).toBe("timeout");
        expect(describeCheckFailure(codeError("ECONNREFUSED"))).toMatchObject({ kind: "network", reason: "The server could not be reached." });
        expect(describeCheckFailure(codeError("ENETUNREACH")).kind).toBe("network");
    });

    it("recognises a failed sign-in", () => {
        const error = Object.assign(new Error("Unable to authorize with the server."), { name: "AuthenticationError" });

        expect(describeCheckFailure(error)).toMatchObject({ kind: "sign-in", reason: "Magnus could not sign in to the server." });
    });

    it("names GitHub when GitHub was the problem", () => {
        expect(describeCheckFailure(new GitHubError("forbidden", "x", 403))).toMatchObject({ kind: "github", status: 403, reason: "GitHub refused the backup (403)." });
        expect(describeCheckFailure(new GitHubError("network", "x"))).toMatchObject({ kind: "github", status: null, reason: "GitHub could not be reached." });
    });

    it("passes anything else through as a sentence", () => {
        expect(describeCheckFailure(new Error("Something odd"))).toMatchObject({ kind: "other", reason: "Something odd." });
        expect(describeCheckFailure("")).toMatchObject({ kind: "other", reason: "The check did not finish." });
    });

    it("never uses em dashes or double hyphens in a reason", () => {
        const errors = [new MagnusHttpError(403, "x"), new MagnusHttpError(500, "x"), codeError("ENOTFOUND"), codeError("ETIMEDOUT"), codeError("ECONNRESET"), new GitHubError("forbidden", "x", 403), new GitHubError("network", "x")];

        for (const error of errors) {
            expect(describeCheckFailure(error).reason).not.toMatch(/\u2014|-{2}/);
        }
    });
});

describe("the log of failed checks", () => {
    const entry = (n: number): ICheckLogEntry => ({ at: new Date(NOW.getTime() + n).toISOString(), server: "rock.example.org", status: 403, kind: "refused", message: `m${n}` });

    it("records the time, server, status, kind and message", () => {
        expect(checkLogEntry("rock.example.org", describeCheckFailure(new MagnusHttpError(403, "Denied.")), NOW)).toEqual({
            at: "2026-12-08T07:30:00.000Z",
            server: "rock.example.org",
            status: 403,
            kind: "refused",
            message: "Denied."
        });
        expect(checkLogEntry("rock.example.org", describeCheckFailure(codeError("ENOTFOUND")), NOW).status).toBeNull();
    });

    it("keeps only the newest 50 entries", () => {
        let entries: ICheckLogEntry[] = [];

        for (let i = 0; i < 60; i++) {
            entries = appendCheckLog(entries, entry(i));
        }

        expect(CHECK_LOG_LIMIT).toBe(50);
        expect(entries).toHaveLength(50);
        expect(entries[0].message).toBe("m10");
        expect(entries[49].message).toBe("m59");
    });

    it("reads back what it writes, and survives a damaged file", () => {
        const entries = [entry(1), entry(2)];

        expect(parseCheckLog(serializeCheckLog(entries))).toEqual(entries);
        expect(parseCheckLog(null)).toEqual([]);
        expect(parseCheckLog("{not json")).toEqual([]);
        expect(parseCheckLog(JSON.stringify({ entries: [entry(1), { at: 1 }, null] }))).toEqual([entry(1)]);
    });

    it("gives one line for the console", () => {
        expect(checkLogLine(entry(0))).toBe("Magnus: background backup check of rock.example.org failed at 2026-12-08T07:30:00.000Z (refused 403): m0");
        expect(checkLogLine({ ...entry(0), status: null, kind: "dns" })).toContain("(dns)");
    });

    describe("in the store", () => {
        let work: string | undefined;

        afterEach(() => {
            if (work) {
                rmSync(work, { recursive: true, force: true });
                work = undefined;
            }
        });

        it("lives in backup-check/<server>.log.json under the store", async () => {
            work = mkdtempSync(join(tmpdir(), "magnus-checklog-"));
            const store = new PendingStore(work);

            expect(await store.readCheckLog("https://rock.example.org")).toBeNull();

            await store.writeCheckLog("https://rock.example.org", serializeCheckLog([entry(1)]));

            expect(parseCheckLog(await store.readCheckLog("https://rock.example.org"))).toEqual([entry(1)]);
            expect(parseCheckLog(readFileSync(join(work, "backup-check", "https_rock.example.org.log.json"), "utf8"))).toEqual([entry(1)]);
        });
    });
});

describe("a fresh sign-in after a 403", () => {
    it("is tried the first time", () => {
        expect(maySignInAfterForbidden(undefined, 1000)).toBe(true);
    });

    it("is tried at most once per server every five minutes", () => {
        expect(FORBIDDEN_SIGN_IN_GAP_MS).toBe(5 * 60 * 1000);
        expect(maySignInAfterForbidden(1000, 1000 + FORBIDDEN_SIGN_IN_GAP_MS - 1)).toBe(false);
        expect(maySignInAfterForbidden(1000, 1000 + FORBIDDEN_SIGN_IN_GAP_MS)).toBe(true);
    });

    it("is not blocked forever by a time in the future", () => {
        expect(maySignInAfterForbidden(10 * FORBIDDEN_SIGN_IN_GAP_MS, 0)).toBe(true);
    });
});
