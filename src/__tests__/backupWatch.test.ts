import { describe, expect, it } from "vitest";
import type { IBackupPlan } from "../core/backup/backupPlan";
import { IBackupServerSetup, parseBackupSetups, serializeBackupSetups, withBackedUp, withRoot, withTarget } from "../core/backup/backupSetup";
import {
    ACTIVE_WINDOW_MS,
    ACTIVITY_RETRY_GAP_MS,
    afterBackgroundFailure,
    afterBackgroundSuccess,
    checkIntervalMs,
    checkVerdict,
    clearReport,
    conflictSituation,
    FRESH_WATCH,
    ICheckContext,
    isActivelyUsing,
    itemNeedsRun,
    IWatchState,
    lockDecision,
    lockIsLive,
    lockTtlMs,
    markStreakTold,
    MAX_LOCK_TTL_MS,
    MAX_RETRY_DELAY_MS,
    missingSituation,
    noteReport,
    forgetReports,
    parseCheckLock,
    ReportMemory,
    retryDelayMs,
    retryOnActivity,
    reviewSituation,
    serializeCheckLock,
    shouldTellStreak,
    TELL_AFTER_FAILURES,
    TELL_AFTER_MS
} from "../core/backup/backupWatch";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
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

    it("waits out a back-off, and never stops for good", () => {
        const backingOff = { ...FRESH_WATCH, failures: 1, retryAt: 2000 };

        expect(checkVerdict({ ...ready, state: backingOff })).toBe("backing-off");
        expect(checkVerdict({ ...ready, now: 2000, state: backingOff })).toBe("check");

        let state = FRESH_WATCH;

        for (let i = 0; i < 50; i++) {
            state = afterBackgroundFailure(state, i * HOUR, 30 * MINUTE);
        }
        expect(checkVerdict({ ...ready, now: state.retryAt, state })).toBe("check");
    });

    it("skips the back-off when a person asks or is using Magnus", () => {
        expect(checkVerdict({ ...ready, ignoreBackoff: true, state: { ...FRESH_WATCH, failures: 4, retryAt: 99999 } })).toBe("check");
        expect(checkVerdict({ ...ready, ignoreBackoff: true, busy: true })).toBe("busy");
    });
});

describe("backing off after failures", () => {
    it("waits one interval after the first failure and notes when the streak began", () => {
        expect(afterBackgroundFailure(FRESH_WATCH, 1000, 30 * MINUTE)).toEqual({
            failures: 1,
            retryAt: 1000 + 30 * MINUTE,
            firstFailureAt: 1000,
            lastFailureAt: 1000,
            told: false
        });
    });

    it("doubles the wait with each failure, up to an hour", () => {
        expect([1, 2, 3, 4, 5, 6, 30].map(n => retryDelayMs(n, 5 * MINUTE) / MINUTE)).toEqual([5, 10, 20, 40, 60, 60, 60]);
        expect([1, 2, 3].map(n => retryDelayMs(n, 30 * MINUTE) / MINUTE)).toEqual([30, 60, 60]);
        expect(MAX_RETRY_DELAY_MS).toBe(60 * MINUTE);
    });

    it("never shortens an interval longer than the cap", () => {
        expect(retryDelayMs(1, 2 * HOUR)).toBe(2 * HOUR);
        expect(retryDelayMs(5, 2 * HOUR)).toBe(2 * HOUR);
    });

    it("waits longer when GitHub said when to retry", () => {
        const retryAt = new Date(1000 + 90 * MINUTE);

        expect(afterBackgroundFailure(FRESH_WATCH, 1000, 30 * MINUTE, retryAt).retryAt).toBe(retryAt.getTime());
        expect(afterBackgroundFailure(FRESH_WATCH, 1000, 30 * MINUTE, new Date(0)).retryAt).toBe(1000 + 30 * MINUTE);
    });

    it("keeps the first failure's time and the told flag through a streak", () => {
        let state = afterBackgroundFailure(FRESH_WATCH, 1000, MINUTE);

        state = markStreakTold(afterBackgroundFailure(state, 5000, MINUTE));
        state = afterBackgroundFailure(state, 9000, MINUTE);

        expect(state.failures).toBe(3);
        expect(state.firstFailureAt).toBe(1000);
        expect(state.lastFailureAt).toBe(9000);
        expect(state.told).toBe(true);
    });

    it("starts afresh after a check that worked, clearing the streak and the told flag", () => {
        const failed = markStreakTold(afterBackgroundFailure(afterBackgroundFailure(FRESH_WATCH, 0, MINUTE), 0, MINUTE));

        expect(failed.failures).toBe(2);
        expect(afterBackgroundSuccess()).toEqual(FRESH_WATCH);
        expect(afterBackgroundSuccess().told).toBe(false);
        expect(afterBackgroundFailure(afterBackgroundSuccess(), 0, MINUTE).failures).toBe(1);
    });
});

describe("telling the person about a failure streak", () => {
    const streak = (failures: number, firstAt: number, lastAt: number): IWatchState => ({ failures, retryAt: 0, firstFailureAt: firstAt, lastFailureAt: lastAt, told: false });
    const NOW = 10 * HOUR;
    const using = { now: NOW, focused: true, lastActivityAt: NOW - MINUTE };

    it("tells once a streak has lasted, while the person is using Magnus", () => {
        expect(shouldTellStreak(streak(TELL_AFTER_FAILURES, NOW - TELL_AFTER_MS, NOW), using)).toBe(true);
    });

    it("stays quiet for a short streak", () => {
        expect(shouldTellStreak(streak(TELL_AFTER_FAILURES - 1, NOW - HOUR, NOW), using)).toBe(false);
        expect(shouldTellStreak(streak(10, NOW - TELL_AFTER_MS + 1, NOW), using)).toBe(false);
        expect(shouldTellStreak(FRESH_WATCH, using)).toBe(false);
    });

    it("stays quiet when nobody is there: the window has no focus or Magnus was not used lately", () => {
        const long = streak(8, NOW - 8 * HOUR, NOW);

        expect(shouldTellStreak(long, { ...using, focused: false })).toBe(false);
        expect(shouldTellStreak(long, { ...using, lastActivityAt: null })).toBe(false);
        expect(shouldTellStreak(long, { ...using, lastActivityAt: NOW - ACTIVE_WINDOW_MS - 1 })).toBe(false);
        expect(shouldTellStreak(long, { ...using, lastActivityAt: NOW - ACTIVE_WINDOW_MS })).toBe(true);
    });

    it("tells at most once per streak", () => {
        expect(shouldTellStreak(markStreakTold(streak(5, NOW - HOUR, NOW)), using)).toBe(false);
    });

    it("models the laptop that slept and woke on another network", () => {
        // Failures pile up overnight with nobody at the window: nothing is shown.
        let state = FRESH_WATCH;
        let now = 0;

        for (let i = 0; i < 12; i++) {
            state = afterBackgroundFailure(state, now, 30 * MINUTE);
            expect(shouldTellStreak(state, { now, focused: false, lastActivityAt: null })).toBe(false);
            now = state.retryAt;
        }

        // In the morning the person opens a Magnus file: that retries now, and a refusal then is told.
        expect(retryOnActivity(state, now)).toBe(true);
        state = afterBackgroundFailure(state, now, 30 * MINUTE);
        expect(shouldTellStreak(state, { now, focused: true, lastActivityAt: now })).toBe(true);
    });

    it("counts recent activity only while the window has the focus", () => {
        expect(isActivelyUsing(using)).toBe(true);
        expect(isActivelyUsing({ ...using, focused: false })).toBe(false);
        expect(isActivelyUsing({ ...using, lastActivityAt: NOW + MINUTE })).toBe(false);
    });
});

describe("retrying when the person uses Magnus", () => {
    it("retries only during a streak, at most every few minutes", () => {
        const failed = afterBackgroundFailure(FRESH_WATCH, 1000, 30 * MINUTE);

        expect(retryOnActivity(FRESH_WATCH, 1000)).toBe(false);
        expect(retryOnActivity(failed, 1000 + ACTIVITY_RETRY_GAP_MS - 1)).toBe(false);
        expect(retryOnActivity(failed, 1000 + ACTIVITY_RETRY_GAP_MS)).toBe(true);
    });

    it("retries when the clock went back", () => {
        expect(retryOnActivity(afterBackgroundFailure(FRESH_WATCH, 10 * MINUTE, MINUTE), 0)).toBe(true);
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
