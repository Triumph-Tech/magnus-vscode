/**
 * What went wrong with a background backup check, and the short log of
 * failed checks kept under `~/.magnus/backup-check/<server>.log.json`.
 *
 * Pure: the file is read and written by `PendingStore`, and the VS Code side
 * decides when to log. The log is for a person (or support) looking into why
 * backups paused, so each entry is plain: when, which server, the HTTP status
 * or the kind of error, and the message.
 */

import { MagnusHttpError } from "../../httpErrors";
import { GitHubError } from "./gitHubClient";

/** How many failed checks the log keeps per server; older ones drop off. */
export const CHECK_LOG_LIMIT = 50;

export type CheckFailureKind =
    /** The server answered 401 or 403. */
    | "refused"
    /** The server answered with another error status. */
    | "http-error"
    /** No connection could be made, or it dropped. */
    | "network"
    | "timeout"
    /** The server's name could not be looked up. */
    | "dns"
    /** Magnus could not sign in to the server. */
    | "sign-in"
    /** GitHub refused or failed. */
    | "github"
    | "other";

export interface ICheckFailure {
    kind: CheckFailureKind;
    /** The HTTP status, when there was one. */
    status: number | null;
    /** One plain sentence for people, ending with a full stop. */
    reason: string;
    /** The error's own message, for the log. */
    message: string;
}

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ECONNABORTED", "ESOCKETTIMEDOUT"]);
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN", "EPIPE", "ERR_NETWORK"]);

function errorCode(error: unknown): string | null {
    const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;

    return typeof code === "string" ? code : null;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function sentence(text: string): string {
    const trimmed = text.trim();

    return trimmed === "" ? "" : trimmed.replace(/\.?$/, ".");
}

/** Sorts a failed check into a kind, with a short reason a person can read. */
export function describeCheckFailure(error: unknown): ICheckFailure {
    const message = errorMessage(error);

    if (error instanceof GitHubError) {
        if (error.kind === "network") {
            return { kind: "github", status: error.status, reason: "GitHub could not be reached.", message };
        }
        return {
            kind: "github",
            status: error.status,
            reason: error.status ? `GitHub refused the backup (${error.status}).` : "GitHub refused the backup.",
            message
        };
    }
    if (error instanceof MagnusHttpError) {
        if (error.status === 401 || error.status === 403) {
            return { kind: "refused", status: error.status, reason: `The server refused the request (${error.status}).`, message };
        }
        return { kind: "http-error", status: error.status, reason: `The server answered with an error (${error.status}).`, message };
    }
    if (error instanceof Error && error.name === "AuthenticationError") {
        return { kind: "sign-in", status: null, reason: "Magnus could not sign in to the server.", message };
    }

    const code = errorCode(error);

    if (code && DNS_CODES.has(code)) {
        return { kind: "dns", status: null, reason: "The server's name could not be found on this network.", message };
    }
    if ((code && TIMEOUT_CODES.has(code)) || /timeout/i.test(message)) {
        return { kind: "timeout", status: null, reason: "The server did not answer in time.", message };
    }
    if (code && NETWORK_CODES.has(code)) {
        return { kind: "network", status: null, reason: "The server could not be reached.", message };
    }

    return { kind: "other", status: null, reason: sentence(message) || "The check did not finish.", message };
}

/** One failed check, as the log keeps it. */
export interface ICheckLogEntry {
    /** ISO time of the failure. */
    at: string;
    server: string;
    /** The HTTP status, or null when the error had none. */
    status: number | null;
    kind: CheckFailureKind;
    message: string;
}

export function checkLogEntry(server: string, failure: ICheckFailure, now: Date): ICheckLogEntry {
    return { at: now.toISOString(), server, status: failure.status, kind: failure.kind, message: failure.message };
}

/** The log with one more entry, keeping only the newest `limit`. */
export function appendCheckLog(entries: readonly ICheckLogEntry[], entry: ICheckLogEntry, limit: number = CHECK_LOG_LIMIT): ICheckLogEntry[] {
    const next = [...entries, entry];

    return limit <= 0 ? [] : next.slice(Math.max(0, next.length - limit));
}

function isEntry(value: unknown): value is ICheckLogEntry {
    const v = value as Record<string, unknown> | null;

    return !!v && typeof v === "object"
        && typeof v.at === "string"
        && typeof v.server === "string"
        && (v.status === null || typeof v.status === "number")
        && typeof v.kind === "string"
        && typeof v.message === "string";
}

/** The entries in a log file. A missing or damaged file gives none, and damaged entries are dropped. */
export function parseCheckLog(text: string | null | undefined): ICheckLogEntry[] {
    if (!text) {
        return [];
    }

    try {
        const value = JSON.parse(text) as unknown;
        const entries = Array.isArray(value) ? value : (value as { entries?: unknown } | null)?.entries;

        return Array.isArray(entries) ? entries.filter(isEntry) : [];
    }
    catch {
        return [];
    }
}

export function serializeCheckLog(entries: readonly ICheckLogEntry[]): string {
    return `${JSON.stringify({ entries }, null, 2)}\n`;
}

/** One line for the console when a check fails. */
export function checkLogLine(entry: ICheckLogEntry): string {
    const what = entry.status !== null ? `${entry.kind} ${entry.status}` : entry.kind;

    return `Magnus: background backup check of ${entry.server} failed at ${entry.at} (${what}): ${entry.message}`;
}
