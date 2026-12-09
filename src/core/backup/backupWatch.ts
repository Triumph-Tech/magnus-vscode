/**
 * Decisions for the background catch-up of server-side changes.
 *
 * While VS Code is open, Magnus checks each backed-up item now and then and
 * backs it up when the server changed. The check is cheap: one stamp request
 * per item (`GetTreeStamp`), compared with the stamp stored after the last
 * completed backup. The stamp is only a hint, so anything unclear (no stored
 * stamp, a server that cannot answer, a request that fails) leads to a run,
 * and a run itself compares fingerprints and reads only what changed.
 *
 * Everything here is pure: the timer, the queue and the files live in
 * `backupFeature.ts`.
 */

import { createHash } from "crypto";
import { classifyStampChange, IStampObservation } from "../../pollDecisions";
import type { IBackupConflict, IBackupPlan } from "./backupPlan";

export const DEFAULT_CHECK_MINUTES = 30;
export const MIN_CHECK_MINUTES = 5;
/** How long after a server's session appears the first check runs. */
export const START_CHECK_DELAY_MS = 20 * 1000;
/** A lock never claims more than this, whatever the interval. */
export const MAX_LOCK_TTL_MS = 24 * 60 * 60 * 1000;
/** How far in the future a lock's time may be before it is treated as damaged. */
const CLOCK_SLACK_MS = 60 * 1000;

/**
 * The time between periodic checks, from `magnus.backup.checkMinutes`, or null
 * when it is off. Only an explicit 0 turns it off; anything unusable gives the
 * default, so a typo never silently stops the backups.
 */
export function checkIntervalMs(setting: unknown): number | null {
    if (setting === 0) {
        return null;
    }

    const minutes = typeof setting === "number" && Number.isFinite(setting) && setting > 0 ? setting : DEFAULT_CHECK_MINUTES;

    return Math.max(MIN_CHECK_MINUTES, minutes) * 60 * 1000;
}

/** What asking the server for an item's stamp gave. */
export type StampAnswer =
    | { kind: "answered"; stamp: IStampObservation }
    /** The server has no cheap answer for this item. */
    | { kind: "unsupported" }
    | { kind: "failed" };

/**
 * Whether an item needs a backup run, from its stored stamp and a fresh one.
 * Only a stamp that answered and matches the stored one means "do nothing".
 */
export function itemNeedsRun(stored: IStampObservation | null | undefined, answer: StampAnswer): boolean {
    if (answer.kind !== "answered") {
        return true;
    }

    return classifyStampChange(stored, answer.stamp) !== "unchanged";
}

/**
 * How long the background check waits after failures in a row: the normal
 * interval after the first, doubling with each further failure, up to this.
 * A longer interval from the setting is never shortened.
 */
export const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;
/** A failure streak is mentioned only after at least this many failures in a row... */
export const TELL_AFTER_FAILURES = 3;
/** ...spanning at least this long, so a short trip off the network stays quiet. */
export const TELL_AFTER_MS = 15 * 60 * 1000;
/** A person counts as using Magnus for this long after their last Magnus action. */
export const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
/** While a streak lasts, a Magnus action retries the check at most this often. */
export const ACTIVITY_RETRY_GAP_MS = 5 * 60 * 1000;

/**
 * One server's background state in this window. A failed check never stops
 * the checks; it only pushes the next one back.
 */
export interface IWatchState {
    /** Background checks that failed in a row. */
    failures: number;
    /** No background check before this time (milliseconds since the epoch). */
    retryAt: number;
    /** When the first failure of the current streak happened, or null without one. */
    firstFailureAt: number | null;
    /** When the latest failure happened, or null without one. */
    lastFailureAt: number | null;
    /** The person was already told about this streak. */
    told: boolean;
}

export const FRESH_WATCH: IWatchState = { failures: 0, retryAt: 0, firstFailureAt: null, lastFailureAt: null, told: false };

export type CheckVerdict =
    | "check"
    | "shutting-down"
    | "no-session"
    | "nothing-backed-up"
    | "backing-off"
    | "busy";

export interface ICheckContext {
    state: IWatchState;
    now: number;
    /** The window is closing or the extension is being turned off. */
    disposed: boolean;
    /** A Rock session for the server exists in this window. Never sign in for a check. */
    hasSession: boolean;
    /** The server has at least one item set up for backup. */
    hasItems: boolean;
    /** A run into the same repository and branch is queued or running. */
    busy: boolean;
    /** The person asked for this check (Try Again) or is using Magnus, so the back-off does not apply. */
    ignoreBackoff?: boolean;
}

/** Whether a background check for a server goes ahead now, and if not, why. */
export function checkVerdict(context: ICheckContext): CheckVerdict {
    if (context.disposed) {
        return "shutting-down";
    }
    if (!context.hasItems) {
        return "nothing-backed-up";
    }
    if (!context.hasSession) {
        return "no-session";
    }
    if (!context.ignoreBackoff && context.now < context.state.retryAt) {
        return "backing-off";
    }
    if (context.busy) {
        return "busy";
    }
    return "check";
}

/**
 * The wait before the next check after `failures` failures in a row: one
 * interval, then twice that, and so on, never more than `MAX_RETRY_DELAY_MS`
 * unless the interval itself is longer.
 */
export function retryDelayMs(failures: number, intervalMs: number): number {
    const cap = Math.max(intervalMs, MAX_RETRY_DELAY_MS);
    const doublings = Math.min(Math.max(failures - 1, 0), 20);

    return Math.min(cap, intervalMs * 2 ** doublings);
}

/**
 * After a background check failed, for whatever reason: a refusal from the
 * server, no network, a timeout, or GitHub. The checks go on after a growing
 * wait (longer when GitHub said when to retry). Nothing here tells the person;
 * see `shouldTellStreak`.
 */
export function afterBackgroundFailure(
    state: IWatchState,
    now: number,
    intervalMs: number,
    retryAt?: Date | null
): IWatchState {
    const failures = state.failures + 1;
    const after = Math.max(now + retryDelayMs(failures, intervalMs), retryAt ? retryAt.getTime() : 0);

    return {
        failures,
        retryAt: after,
        firstFailureAt: state.firstFailureAt ?? now,
        lastFailureAt: now,
        told: state.told
    };
}

/** After a check that reached the server, or any manual backup that finished: start afresh. */
export function afterBackgroundSuccess(): IWatchState {
    return { ...FRESH_WATCH };
}

/** The state once the person has been told about its streak. */
export function markStreakTold(state: IWatchState): IWatchState {
    return { ...state, told: true };
}

export interface IActivity {
    now: number;
    /** The VS Code window has the focus. */
    focused: boolean;
    /** When the person last did something with Magnus in this window, or null. */
    lastActivityAt: number | null;
}

/** Whether the person is using Magnus right now: the window has the focus and they acted recently. */
export function isActivelyUsing(activity: IActivity): boolean {
    return activity.focused
        && activity.lastActivityAt !== null
        && activity.now - activity.lastActivityAt >= 0
        && activity.now - activity.lastActivityAt <= ACTIVE_WINDOW_MS;
}

/**
 * Whether to tell the person about a failure streak, right after a check
 * failed. Only once per streak, only once it has lasted (`TELL_AFTER_FAILURES`
 * failures over at least `TELL_AFTER_MS`), and only while the person is using
 * Magnus, so a laptop that slept on another network shows nothing by itself.
 */
export function shouldTellStreak(state: IWatchState, activity: IActivity): boolean {
    return !state.told
        && state.failures >= TELL_AFTER_FAILURES
        && state.firstFailureAt !== null
        && activity.now - state.firstFailureAt >= TELL_AFTER_MS
        && isActivelyUsing(activity);
}

/**
 * Whether a Magnus action by the person should run the check now, ahead of
 * the back-off: only during a streak, and not more often than
 * `ACTIVITY_RETRY_GAP_MS`. A check that then fails while they are here is
 * what may tell them; one that works ends the streak quietly.
 */
export function retryOnActivity(state: IWatchState, now: number): boolean {
    if (state.failures === 0 || state.lastFailureAt === null) {
        return false;
    }
    if (now < state.lastFailureAt) {
        // The clock went back: retry rather than wait an unknown time.
        return true;
    }
    return now - state.lastFailureAt >= ACTIVITY_RETRY_GAP_MS;
}

// #region Already reported

/**
 * What a window already told the person about each server, so a background
 * check that finds the same situation again stays quiet. Keyed by server and
 * by the kind of report; the value names the situation.
 */
export type ReportMemory = ReadonlyMap<string, string>;

export type ReportKind = "review" | "conflicts" | "missing";

function memoryKey(server: string, kind: ReportKind): string {
    return `${server}\n${kind}`;
}

function digest(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

/**
 * The situation an automatic run left for review: what it would add, change
 * and remove, the files it would leave alone, and whether an item was never
 * backed up. Any change to the plan gives a different value.
 */
export function reviewSituation(plan: Pick<IBackupPlan, "add" | "update" | "remove" | "conflicts">, firstBackup: boolean): string {
    return digest({
        firstBackup,
        add: plan.add.map(w => [w.path, w.sha]),
        update: plan.update.map(w => [w.path, w.sha]),
        remove: plan.remove.map(r => r.path),
        conflicts: plan.conflicts.map(c => [c.path, c.serverSha, c.repoSha])
    });
}

/** The situation of files left alone because a person wrote them. */
export function conflictSituation(conflicts: readonly IBackupConflict[]): string {
    return digest(conflicts.map(c => [c.path, c.serverSha, c.repoSha]));
}

/** The situation of items that could not be found on the server. */
export function missingSituation(missing: readonly (readonly string[])[]): string {
    return digest(missing.map(m => [...m]));
}

/**
 * Whether to tell the person about a situation, and the memory afterwards.
 * The same situation for the same server and kind is told once.
 */
export function noteReport(memory: ReportMemory, server: string, kind: ReportKind, situation: string): { report: boolean; memory: ReportMemory } {
    const key = memoryKey(server, kind);

    if (memory.get(key) === situation) {
        return { report: false, memory };
    }

    const next = new Map(memory);

    next.set(key, situation);
    return { report: true, memory: next };
}

/** The memory without one kind of report for a server, once that situation is over. */
export function clearReport(memory: ReportMemory, server: string, kind: ReportKind): ReportMemory {
    const key = memoryKey(server, kind);

    if (!memory.has(key)) {
        return memory;
    }

    const next = new Map(memory);

    next.delete(key);
    return next;
}

/** The memory without anything reported for a server, after the person runs a backup. */
export function forgetReports(memory: ReportMemory, server: string): ReportMemory {
    const prefix = `${server}\n`;
    const next = new Map([...memory].filter(([key]) => !key.startsWith(prefix)));

    return next.size === memory.size ? memory : next;
}

// #endregion

// #region Cross-window lock

/**
 * A small file under `~/.magnus` saying which VS Code window does the
 * background checks for a server. The holder renews it on each check; a lock
 * not renewed within its time to live (twice the holder's interval, at most a
 * day) is free to take. It only decides who checks: manual and after-push
 * backups never look at it, and if two windows ever do check at once, GitHub
 * refuses the second commit that is not on top of the first, and that run
 * reads the branch again.
 */
export interface ICheckLock {
    owner: string;
    /** When the holder last renewed it, milliseconds since the epoch. */
    heartbeatAt: number;
    ttlMs: number;
}

export function lockTtlMs(intervalMs: number): number {
    return Math.min(2 * intervalMs, MAX_LOCK_TTL_MS);
}

export function parseCheckLock(text: string | null | undefined): ICheckLock | null {
    if (!text) {
        return null;
    }

    try {
        const value = JSON.parse(text) as Record<string, unknown>;

        if (value && typeof value.owner === "string" && value.owner !== ""
            && typeof value.heartbeatAt === "number" && Number.isFinite(value.heartbeatAt)
            && typeof value.ttlMs === "number" && Number.isFinite(value.ttlMs)) {
            return { owner: value.owner, heartbeatAt: value.heartbeatAt, ttlMs: value.ttlMs };
        }
    }
    catch {
        // A damaged lock holds nothing.
    }
    return null;
}

export function serializeCheckLock(lock: ICheckLock): string {
    return `${JSON.stringify({ owner: lock.owner, heartbeatAt: lock.heartbeatAt, ttlMs: lock.ttlMs })}\n`;
}

/** Whether a lock still holds. A damaged, overlong or future-dated lock does not. */
export function lockIsLive(lock: ICheckLock | null, now: number): boolean {
    if (!lock || lock.ttlMs <= 0 || lock.ttlMs > MAX_LOCK_TTL_MS) {
        return false;
    }
    if (lock.heartbeatAt > now + CLOCK_SLACK_MS) {
        return false;
    }
    return now - lock.heartbeatAt < lock.ttlMs;
}

/** What this window may do with the lock: take it, renew its own, or leave it to another window. */
export function lockDecision(lock: ICheckLock | null, me: string, now: number): "take" | "renew" | "held" {
    if (lock && lock.owner === me) {
        return "renew";
    }
    return lockIsLive(lock, now) ? "held" : "take";
}

// #endregion
