/**
 * Where each server's backup goes, and which items it covers.
 *
 * Kept in the shared store as `backup.json`, one entry per server:
 *
 *   { "version": 1, "servers": [ {
 *       "serverUrl": "https://rock.example.org",
 *       "owner": "example", "repo": "rock-backup", "branch": "main",
 *       "baseFolder": "example.org",
 *       "roots": [ { "displaySegments": ["Mobile Apps", "Main App"],
 *                    "uri": "/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/3",
 *                    "backedUpAt": "2026-12-04T10:00:00.000Z",
 *                    "stamp": { "stamp": "2026-12-04T09:58:12Z", "itemCount": 1312 } } ] } ] }
 *
 * `stamp` is the server's change stamp for the item (`GetTreeStamp`), taken
 * just before the listing of the last completed backup. The background check
 * compares it with a fresh one to decide whether a backup is worth running.
 * It is only a hint: a missing stamp means "not known", and a run follows.
 *
 * No GitHub token is ever kept here: VS Code holds the sign-in, and Magnus
 * asks for it on every run. A root's `uri` is the descriptor URI the server
 * sent for it, kept only as a hint to find the item again if it is renamed;
 * the display names are what the backup follows.
 */

import type { IStampObservation } from "../../pollDecisions";
import { normalizeServer } from "../itemUris";
import { compareText, normalizeBaseFolder } from "./backupPaths";
import type { IBackupTarget } from "./commitMessages";

export const BACKUP_SETUP_VERSION = 1;
export const BACKUP_SETUP_FILE = "backup.json";

/** One item backed up, such as a mobile app. */
export interface IBackupRoot {
    /** Display names from the level below the server down to the item. */
    displaySegments: string[];
    /** The descriptor URI the server sent for the item, when known. */
    uri: string | null;
    /** When the item was last backed up from this computer, or null if never. */
    backedUpAt: string | null;
    /** The server's stamp for the item, taken before the last completed backup listed it. */
    stamp?: IStampObservation;
}

function parseStamp(value: unknown): IStampObservation | undefined {
    if (!value || typeof value !== "object") {
        return undefined;
    }

    const raw = value as Record<string, unknown>;

    if (typeof raw.itemCount !== "number" || !Number.isFinite(raw.itemCount)) {
        return undefined;
    }
    if (raw.stamp !== null && typeof raw.stamp !== "string") {
        return undefined;
    }

    return { stamp: raw.stamp, itemCount: raw.itemCount };
}

function rootJson(root: IBackupRoot): Record<string, unknown> {
    const json: Record<string, unknown> = { displaySegments: [...root.displaySegments], uri: root.uri, backedUpAt: root.backedUpAt };

    if (root.stamp) {
        json.stamp = { stamp: root.stamp.stamp, itemCount: root.stamp.itemCount };
    }
    return json;
}

export interface IBackupServerSetup extends IBackupTarget {
    /** The server as it appears in the Servers list. */
    serverUrl: string;
    roots: IBackupRoot[];
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(v => typeof v === "string");
}

function parseRoot(value: unknown): IBackupRoot | null {
    if (!value || typeof value !== "object") {
        return null;
    }

    const raw = value as Record<string, unknown>;

    if (!isStringArray(raw.displaySegments) || raw.displaySegments.length === 0) {
        return null;
    }

    const root: IBackupRoot = {
        displaySegments: [...raw.displaySegments],
        uri: typeof raw.uri === "string" && raw.uri !== "" ? raw.uri : null,
        backedUpAt: typeof raw.backedUpAt === "string" && raw.backedUpAt !== "" ? raw.backedUpAt : null
    };
    const stamp = parseStamp(raw.stamp);

    if (stamp) {
        root.stamp = stamp;
    }
    return root;
}

function parseServer(value: unknown): IBackupServerSetup | null {
    if (!value || typeof value !== "object") {
        return null;
    }

    const raw = value as Record<string, unknown>;
    const text = (key: string): string | null => typeof raw[key] === "string" && (raw[key] as string).trim() !== "" ? (raw[key] as string).trim() : null;
    const serverUrl = text("serverUrl");
    const owner = text("owner");
    const repo = text("repo");
    const branch = text("branch");

    if (!serverUrl || !owner || !repo || !branch) {
        return null;
    }

    let baseFolder: string;

    try {
        baseFolder = normalizeBaseFolder(typeof raw.baseFolder === "string" ? raw.baseFolder : "");
    }
    catch {
        return null;
    }

    const roots: IBackupRoot[] = [];

    for (const each of Array.isArray(raw.roots) ? raw.roots : []) {
        const root = parseRoot(each);

        if (root && !roots.some(r => sameSegments(r.displaySegments, root.displaySegments))) {
            roots.push(root);
        }
    }

    return { serverUrl, owner, repo, branch, baseFolder, roots };
}

/**
 * Read `backup.json`. `null` means the file does not exist. A damaged file or
 * entry is skipped rather than failing, and a second entry for the same
 * server is ignored.
 */
export function parseBackupSetups(text: string | null | undefined): IBackupServerSetup[] {
    if (text === null || text === undefined || text.trim() === "") {
        return [];
    }

    let value: unknown;

    try {
        value = JSON.parse(text);
    }
    catch {
        return [];
    }

    const servers = value && typeof value === "object" ? (value as Record<string, unknown>).servers : undefined;
    const result: IBackupServerSetup[] = [];

    for (const each of Array.isArray(servers) ? servers : []) {
        const setup = parseServer(each);

        if (setup && !result.some(s => sameServer(s.serverUrl, setup.serverUrl))) {
            result.push(setup);
        }
    }

    return result;
}

/** The text of `backup.json`, servers in a stable order. */
export function serializeBackupSetups(setups: readonly IBackupServerSetup[]): string {
    const servers = [...setups]
        .sort((a, b) => compareText(normalizeServer(a.serverUrl), normalizeServer(b.serverUrl)))
        .map(s => ({
            serverUrl: s.serverUrl,
            owner: s.owner,
            repo: s.repo,
            branch: s.branch,
            baseFolder: s.baseFolder,
            roots: s.roots.map(rootJson)
        }));

    return `${JSON.stringify({ version: BACKUP_SETUP_VERSION, servers }, null, 2)}\n`;
}

export function sameServer(a: string, b: string): boolean {
    return normalizeServer(a) === normalizeServer(b);
}

export function sameSegments(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((s, i) => s === b[i]);
}

export function findSetup(setups: readonly IBackupServerSetup[], serverUrl: string): IBackupServerSetup | undefined {
    return setups.find(s => sameServer(s.serverUrl, serverUrl));
}

/** The set-up root for a tree item: same display names, or else the same descriptor URI. */
export function findRoot(setup: IBackupServerSetup | undefined, displaySegments: readonly string[] | null, uri: string | null | undefined): IBackupRoot | undefined {
    if (!setup) {
        return undefined;
    }

    return (displaySegments ? setup.roots.find(r => sameSegments(r.displaySegments, displaySegments)) : undefined)
        ?? (uri ? setup.roots.find(r => r.uri !== null && r.uri === uri) : undefined);
}

/** The setups with one server's entry added or replaced. */
export function withSetup(setups: readonly IBackupServerSetup[], setup: IBackupServerSetup): IBackupServerSetup[] {
    return [...setups.filter(s => !sameServer(s.serverUrl, setup.serverUrl)), setup];
}

/** A server's setup with a root added, or its URI refreshed if already there. */
export function withRoot(setup: IBackupServerSetup, displaySegments: readonly string[], uri: string | null): IBackupServerSetup {
    const existing = findRoot(setup, displaySegments, null);

    if (existing) {
        return { ...setup, roots: setup.roots.map(r => (r === existing ? { ...r, uri: uri ?? r.uri } : r)) };
    }

    return { ...setup, roots: [...setup.roots, { displaySegments: [...displaySegments], uri, backedUpAt: null }] };
}

/** A server's setup without a root. Nothing in the repository is touched by this. */
export function withoutRoot(setup: IBackupServerSetup, displaySegments: readonly string[]): IBackupServerSetup {
    return { ...setup, roots: setup.roots.filter(r => !sameSegments(r.displaySegments, displaySegments)) };
}

/**
 * Record a finished run: each root backed up gets the time and the stamp
 * taken before it was listed, and a root found under a new name takes that
 * name from now on. A root with no stamp this run keeps none, so the next
 * background check looks again.
 */
export function withBackedUp(
    setup: IBackupServerSetup,
    done: readonly { previous: readonly string[]; current: readonly string[]; uri: string | null; stamp?: IStampObservation | null }[],
    at: string
): IBackupServerSetup {
    const roots = setup.roots.map(root => {
        const match = done.find(d => sameSegments(d.previous, root.displaySegments));

        if (!match) {
            return root;
        }

        const next: IBackupRoot = { displaySegments: [...match.current], uri: match.uri ?? root.uri, backedUpAt: at };

        if (match.stamp) {
            next.stamp = { stamp: match.stamp.stamp, itemCount: match.stamp.itemCount };
        }
        return next;
    });

    return { ...setup, roots };
}

/**
 * The same items sent somewhere else. Every root counts as never backed up
 * there, so the first run to the new place asks before committing.
 */
export function withTarget(setup: IBackupServerSetup, target: IBackupTarget): IBackupServerSetup {
    return {
        ...setup,
        owner: target.owner,
        repo: target.repo,
        branch: target.branch,
        baseFolder: normalizeBaseFolder(target.baseFolder),
        roots: setup.roots.map(r => ({ displaySegments: [...r.displaySegments], uri: r.uri, backedUpAt: null }))
    };
}

/**
 * Endings that take two labels, such as `co.uk`, so the main domain under
 * them keeps three: `www.church.co.uk` suggests `church.co.uk`.
 */
export const TWO_PART_ENDINGS: readonly string[] = [
    "co.uk", "org.uk", "ac.uk", "me.uk", "ltd.uk", "plc.uk",
    "com.au", "org.au", "net.au", "edu.au", "asn.au",
    "co.nz", "org.nz", "net.nz", "ac.nz",
    "co.za", "org.za", "net.za",
    "com.br", "org.br", "net.br",
    "com.mx", "org.mx",
    "co.jp", "or.jp",
    "co.in", "org.in",
    "com.sg", "org.sg",
    "co.ke", "or.ke",
    "com.ng", "org.ng",
    "com.ph", "org.ph"
];

/** A host split into its main domain and the labels in front of it. */
function splitHost(serverUrl: string): { domain: string; subdomain: string; port: string } {
    const authority = normalizeServer(serverUrl).replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^[^@]*@/, "");
    const portMatch = /^(.*?)(:\d+)?$/.exec(authority);
    const host = portMatch ? portMatch[1] : authority;
    const port = portMatch && portMatch[2] ? portMatch[2] : "";
    const labels = host.split(".");
    const isAddress = host.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(host);

    if (isAddress || labels.length < 3 || labels.some(l => l === "")) {
        return { domain: host, subdomain: "", port };
    }

    const lastTwo = labels.slice(-2).join(".");
    const keep = TWO_PART_ENDINGS.includes(lastTwo) ? 3 : 2;

    if (labels.length <= keep) {
        return { domain: host, subdomain: "", port };
    }

    return { domain: labels.slice(-keep).join("."), subdomain: labels.slice(0, -keep).join("."), port };
}

function safeFolder(name: string): string {
    try {
        return normalizeBaseFolder(name);
    }
    catch {
        return "";
    }
}

/**
 * A folder name to suggest for a server: its main domain, without any
 * subdomain, so partners sort by name. `https://rock.gracechurch.org` and
 * `https://my.gracechurch.org` both suggest `gracechurch.org`. Addresses,
 * `localhost` and names with no dots stay as they are. A port is kept.
 */
export function suggestBaseFolder(serverUrl: string): string {
    const { domain, port } = splitHost(serverUrl);

    return safeFolder(`${domain}${port}`);
}

function sameRepositoryAndBranch(a: Pick<IBackupTarget, "owner" | "repo" | "branch">, b: Pick<IBackupTarget, "owner" | "repo" | "branch">): boolean {
    return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase() && a.branch === b.branch;
}

/**
 * The other server whose backup already goes to this folder of the same
 * repository and branch, if any. Folders are compared without letter case,
 * since a checkout on Windows or a Mac cannot keep two that differ only so.
 */
export function folderTakenBy(
    setups: readonly IBackupServerSetup[],
    serverUrl: string,
    target: IBackupTarget
): IBackupServerSetup | undefined {
    let folder: string;

    try {
        folder = normalizeBaseFolder(target.baseFolder).toLowerCase();
    }
    catch {
        return undefined;
    }

    return setups.find(s => !sameServer(s.serverUrl, serverUrl)
        && sameRepositoryAndBranch(s, target)
        && s.baseFolder.toLowerCase() === folder);
}

/**
 * The folder to suggest for a server going to this repository and branch.
 * Normally its main domain. When another server already backs up there, the
 * dropped subdomain goes after the domain, `example.org-sandbox`, so the two
 * sit side by side; a number is added if that is taken too.
 */
export function suggestBaseFolderFor(
    serverUrl: string,
    target: Pick<IBackupTarget, "owner" | "repo" | "branch">,
    setups: readonly IBackupServerSetup[]
): string {
    const { domain, subdomain, port } = splitHost(serverUrl);
    const free = (folder: string): boolean => folder !== "" && !folderTakenBy(setups, serverUrl, { ...target, baseFolder: folder });
    const plain = safeFolder(`${domain}${port}`);

    if (plain === "" || free(plain)) {
        return plain;
    }

    const extra = subdomain === "" ? "" : safeFolder(`${domain}${port}-${subdomain.replace(/\./g, "-")}`);

    if (extra !== "" && free(extra)) {
        return extra;
    }

    const stem = extra !== "" ? extra : plain;

    for (let n = 2; n < 100; n++) {
        if (free(`${stem}-${n}`)) {
            return `${stem}-${n}`;
        }
    }

    return stem;
}

/**
 * Read what a person typed as a repository: `owner/name`, optionally as a
 * github.com address or ending in `.git`. Null when it is not one.
 */
export function parseRepositoryInput(text: string): { owner: string; repo: string } | null {
    let value = text.trim();

    value = value.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/^git@github\.com:/i, "");
    value = value.replace(/\/+$/, "").replace(/\.git$/i, "");

    const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(value);

    if (!match || match[2] === "." || match[2] === "..") {
        return null;
    }

    return { owner: match[1], repo: match[2] };
}

/** The quiet period after a push before an automatic backup, from the setting. At least one minute. */
export function quietPeriodMs(setting: unknown): number {
    const minutes = typeof setting === "number" && Number.isFinite(setting) ? setting : 60;

    return Math.max(1, minutes) * 60 * 1000;
}

/** The longest a push waits for its backup while more pushes keep arriving, from the setting. At least one minute. */
export function longestWaitMs(setting: unknown): number {
    const minutes = typeof setting === "number" && Number.isFinite(setting) ? setting : 240;

    return Math.max(1, minutes) * 60 * 1000;
}

/**
 * How long to wait after a push before backing up. Each push restarts the
 * quiet period, so a run of pushes becomes one commit, but never later than
 * the longest wait after the first push of the run.
 */
export function pushWaitMs(firstPushAt: number, now: number, quietMs: number, longestMs: number): number {
    return Math.max(0, Math.min(quietMs, firstPushAt + longestMs - now));
}
