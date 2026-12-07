import { describe, expect, it } from "vitest";
import type { IBackupPlan } from "../core/backup/backupPlan";
import { IBackupServerSetup, parseBackupSetups, serializeBackupSetups, withBackedUp, withRoot, withTarget } from "../core/backup/backupSetup";
import {
    afterBackgroundFailure,
    afterBackgroundSuccess,
    checkIntervalMs,
    checkVerdict,
    clearReport,
    conflictSituation,
    FRESH_WATCH,
    ICheckContext,
    itemNeedsRun,
    lockDecision,
    lockIsLive,
    lockTtlMs,
    MAX_LOCK_TTL_MS,
    missingSituation,
    noteReport,
    forgetReports,
    parseCheckLock,
    ReportMemory,
    reviewSituation,
    serializeCheckLock
} from "../core/backup/backupWatch";

const MINUTE = 60 * 1000;
const SERVER = "https://rock.example.org";
const STAMP = { stamp: "2026-12-04T10:00:00Z", itemCount: 120 };

describe("the check interval setting", () => {
    it("defaults to 30 minutes and never goes below 5", () => {
        expect(checkIntervalMs(undefined)).toBe(30 * MINUTE);
        expect(checkIntervalMs(45)).toBe(45 * MINUTE);
        expect(checkIntervalMs(1)).toBe(5 * MINUTE);
        expect(checkIntervalMs(0.5)).toBe(5 * MINUTE);
    });

    it("turns off only for an explicit 0; anything unusable gives the default", () => {
        expect(checkIntervalMs(0)).toBeNull();
        expect(checkIntervalMs(-3)).toBe(30 * MINUTE);
        expect(checkIntervalMs(Number.NaN)).toBe(30 * MINUTE);
        expect(checkIntervalMs("10")).toBe(30 * MINUTE);
    });
});

describe("comparing stamps", () => {
    it("does nothing only when the stamp answered and matches the stored one", () => {
        expect(itemNeedsRun(STAMP, { kind: "answered", stamp: { ...STAMP } })).toBe(false);
    });

    it("runs when the stamp or the item count moved", () => {
        expect(itemNeedsRun(STAMP, { kind: "answered", stamp: { ...STAMP, stamp: "2026-12-04T10:05:00Z" } })).toBe(true);
        // A removal does not move the newest time, but it moves the count.
        expect(itemNeedsRun(STAMP, { kind: "answered", stamp: { ...STAMP, itemCount: 119 } })).toBe(true);
    });

    it("runs when nothing is stored, the server cannot answer, or the request failed", () => {
        expect(itemNeedsRun(undefined, { kind: "answered", stamp: STAMP })).toBe(true);
        expect(itemNeedsRun(STAMP, { kind: "unsupported" })).toBe(true);
        expect(itemNeedsRun(STAMP, { kind: "failed" })).toBe(true);
    });
});

describe("whether a check goes ahead", () => {
    const ready: ICheckContext = { state: FRESH_WATCH, now: 1000, disposed: false, hasSession: true, hasItems: true, busy: false };

    it("goes ahead when nothing stands in the way", () => {
        expect(checkVerdict(ready)).toBe("check");
    });

    it("never starts during shutdown, without a session, or with nothing backed up", () => {
        expect(checkVerdict({ ...ready, disposed: true })).toBe("shutting-down");
        expect(checkVerdict({ ...ready, hasSession: false })).toBe("no-session");
        expect(checkVerdict({ ...ready, hasItems: false })).toBe("nothing-backed-up");
    });

    it("skips the tick when a run for that server is queued or running", () => {
        expect(checkVerdict({ ...ready, busy: true })).toBe("busy");
    });

    it("waits out a back-off and stays stopped after repeated failures", () => {
        expect(checkVerdict({ ...ready, state: { failures: 1, retryAt: 2000, stopped: false } })).toBe("backing-off");
        expect(checkVerdict({ ...ready, now: 2000, state: { failures: 1, retryAt: 2000, stopped: false } })).toBe("check");
        expect(checkVerdict({ ...ready, now: 99999, state: { failures: 3, retryAt: 0, stopped: true } })).toBe("stopped");
    });
});

describe("backing off after failures", () => {
    it("waits at least one interval after a failure", () => {
        const { state, warn } = afterBackgroundFailure(FRESH_WATCH, 1000, 30 * MINUTE);

        expect(state).toEqual({ failures: 1, retryAt: 1000 + 30 * MINUTE, stopped: false });
        expect(warn).toBe(false);
    });

    it("waits longer when GitHub said when to retry", () => {
        const retryAt = new Date(1000 + 90 * MINUTE);

        expect(afterBackgroundFailure(FRESH_WATCH, 1000, 30 * MINUTE, retryAt).state.retryAt).toBe(retryAt.getTime());
        expect(afterBackgroundFailure(FRESH_WATCH, 1000, 30 * MINUTE, new Date(0)).state.retryAt).toBe(1000 + 30 * MINUTE);
    });

    it("stops after three failures in a row and warns exactly once", () => {
        let state = FRESH_WATCH;
        const warnings: boolean[] = [];

        for (let i = 0; i < 5; i++) {
            const next = afterBackgroundFailure(state, i, MINUTE);

            state = next.state;
            warnings.push(next.warn);
        }

        expect(state.stopped).toBe(true);
        expect(warnings).toEqual([false, false, true, false, false]);
    });

    it("starts afresh after a run that finished", () => {
        const failed = afterBackgroundFailure(afterBackgroundFailure(FRESH_WATCH, 0, MINUTE).state, 0, MINUTE).state;

        expect(failed.failures).toBe(2);
        expect(afterBackgroundSuccess()).toEqual(FRESH_WATCH);
        expect(afterBackgroundFailure(afterBackgroundSuccess(), 0, MINUTE).state.failures).toBe(1);
    });
});

describe("remembering what was already reported", () => {
    const plan = (overrides: Partial<IBackupPlan> = {}): Pick<IBackupPlan, "add" | "update" | "remove" | "conflicts"> => ({
        add: [],
        update: [{ path: "a.lava", contentUrl: "u", sha: "1" }],
        remove: [{ path: "gone.lava", contentUrl: "g" }],
        conflicts: [],
        ...overrides
    });

    it("reports a situation once, and again only when the plan changes", () => {
        let memory: ReportMemory = new Map();
        const tell = (situation: string): boolean => {
            const noted = noteReport(memory, SERVER, "review", situation);

            memory = noted.memory;
            return noted.report;
        };

        expect(tell(reviewSituation(plan(), false))).toBe(true);
        expect(tell(reviewSituation(plan(), false))).toBe(false);
        expect(tell(reviewSituation(plan({ update: [{ path: "a.lava", contentUrl: "u", sha: "2" }] }), false))).toBe(true);
        expect(tell(reviewSituation(plan({ update: [{ path: "a.lava", contentUrl: "u", sha: "2" }] }), true))).toBe(true);
    });

    it("keeps servers and kinds apart", () => {
        const first = noteReport(new Map(), SERVER, "review", "x").memory;

        expect(noteReport(first, "https://other.org", "review", "x").report).toBe(true);
        expect(noteReport(first, SERVER, "conflicts", "x").report).toBe(true);
    });

    it("forgets a server's reports when the person runs a backup, and one kind when its situation is over", () => {
        let memory = noteReport(new Map(), SERVER, "review", "x").memory;

        memory = noteReport(memory, SERVER, "missing", missingSituation([["Mobile Apps", "Gone"]])).memory;
        memory = noteReport(memory, "https://other.org", "review", "x").memory;

        expect(noteReport(clearReport(memory, SERVER, "review"), SERVER, "review", "x").report).toBe(true);
        expect(noteReport(clearReport(memory, SERVER, "review"), SERVER, "missing", missingSituation([["Mobile Apps", "Gone"]])).report).toBe(false);

        const forgotten = forgetReports(memory, SERVER);

        expect(noteReport(forgotten, SERVER, "review", "x").report).toBe(true);
        expect(noteReport(forgotten, "https://other.org", "review", "x").report).toBe(false);
    });

    it("tells conflict situations apart by path and content", () => {
        const a = conflictSituation([{ path: "p", contentUrl: "u", serverSha: "1", repoSha: "2" }]);

        expect(conflictSituation([{ path: "p", contentUrl: "u", serverSha: "1", repoSha: "2" }])).toBe(a);
        expect(conflictSituation([{ path: "p", contentUrl: "u", serverSha: "1", repoSha: "3" }])).not.toBe(a);
    });
});

describe("the cross-window check lock", () => {
    const lock = { owner: "window-a", heartbeatAt: 1_000_000, ttlMs: lockTtlMs(30 * MINUTE) };

    it("lives for twice the holder's interval, at most a day", () => {
        expect(lockTtlMs(30 * MINUTE)).toBe(60 * MINUTE);
        expect(lockTtlMs(48 * 60 * MINUTE)).toBe(MAX_LOCK_TTL_MS);
    });

    it("reads back what it writes and ignores damaged text", () => {
        expect(parseCheckLock(serializeCheckLock(lock))).toEqual(lock);
        expect(parseCheckLock("{")).toBeNull();
        expect(parseCheckLock(JSON.stringify({ owner: "", heartbeatAt: 1, ttlMs: 1 }))).toBeNull();
        expect(parseCheckLock(null)).toBeNull();
    });

    it("leaves a live lock to its holder and lets the holder renew it", () => {
        expect(lockDecision(lock, "window-b", lock.heartbeatAt + 59 * MINUTE)).toBe("held");
        expect(lockDecision(lock, "window-a", lock.heartbeatAt + 59 * MINUTE)).toBe("renew");
        expect(lockDecision(null, "window-b", 0)).toBe("take");
    });

    it("never lets a stale lock block checks for more than twice the interval", () => {
        expect(lockDecision(lock, "window-b", lock.heartbeatAt + 60 * MINUTE)).toBe("take");
    });

    it("treats a future-dated or overlong lock as free", () => {
        expect(lockIsLive({ ...lock, heartbeatAt: lock.heartbeatAt + 10 * MINUTE }, lock.heartbeatAt)).toBe(false);
        expect(lockIsLive({ ...lock, ttlMs: MAX_LOCK_TTL_MS + 1 }, lock.heartbeatAt)).toBe(false);
        expect(lockIsLive({ ...lock, ttlMs: 0 }, lock.heartbeatAt)).toBe(false);
    });
});

describe("stamps in the setup file", () => {
    const APP = ["Mobile Apps", "Main App"];
    const setup: IBackupServerSetup = {
        serverUrl: SERVER,
        owner: "example",
        repo: "rock-backup",
        branch: "main",
        baseFolder: "example.org",
        roots: [{ displaySegments: APP, uri: "/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/3", backedUpAt: null }]
    };

    it("records the stamp taken before the listing of a completed run, and reads it back", () => {
        const done = withBackedUp(setup, [{ previous: APP, current: APP, uri: setup.roots[0].uri, stamp: STAMP }], "2026-12-04T10:01:00.000Z");

        expect(done.roots[0].stamp).toEqual(STAMP);
        expect(parseBackupSetups(serializeBackupSetups([done]))[0].roots[0].stamp).toEqual(STAMP);
    });

    it("keeps no stamp when the run could not get one, so the next check looks again", () => {
        const stamped = withBackedUp(setup, [{ previous: APP, current: APP, uri: null, stamp: STAMP }], "t1");
        const unknown = withBackedUp(stamped, [{ previous: APP, current: APP, uri: null, stamp: null }], "t2");

        expect(unknown.roots[0].stamp).toBeUndefined();
        expect(JSON.parse(serializeBackupSetups([unknown])).servers[0].roots[0]).not.toHaveProperty("stamp");
    });

    it("drops a damaged stamp and forgets stamps when backups move somewhere else", () => {
        const text = serializeBackupSetups([withBackedUp(setup, [{ previous: APP, current: APP, uri: null, stamp: STAMP }], "t")]).replace('"itemCount": 120', '"itemCount": "many"');

        expect(parseBackupSetups(text)[0].roots[0].stamp).toBeUndefined();

        const stamped = withBackedUp(setup, [{ previous: APP, current: APP, uri: null, stamp: STAMP }], "t");

        expect(withTarget(stamped, { owner: "o", repo: "r", branch: "b", baseFolder: "" }).roots[0]).toEqual({ displaySegments: APP, uri: setup.roots[0].uri, backedUpAt: null });
        expect(withRoot(stamped, APP, "/new").roots[0].stamp).toEqual(STAMP);
    });
});
