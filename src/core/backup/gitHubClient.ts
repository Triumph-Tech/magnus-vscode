/**
 * The GitHub REST calls Backup to GitHub makes, on Node's own HTTP modules.
 *
 * Everything goes through Git's object endpoints (trees, blobs, commits, refs),
 * so a backup never clones and never writes to the user's disk. The branch is
 * moved only by a fast-forward ref update; this client has no way to force.
 *
 * The token is sent only to the configured API origin, in the Authorization
 * header, and is never put in a URL, a log line or an error message.
 *
 * Limits and pacing, from GitHub's REST documentation:
 * - Mutating requests are spaced at least `mutationIntervalMs` apart (default
 *   one second), as the best practices page asks, which also keeps content
 *   creation under the 80 per minute secondary limit.
 * - A rate-limited answer (403 or 429) is retried after `retry-after`, or
 *   `x-ratelimit-reset` when `x-ratelimit-remaining` is 0, or one minute with
 *   exponential growth otherwise, but only while the wait is at most
 *   `maxRateLimitWaitMs`. Longer waits surface as a "rate-limited" error that
 *   says when to try again.
 * - Small UTF-8 text goes inline in the create-tree call; anything else is
 *   uploaded as a base64 blob first. See `DEFAULT_INLINE_MAX_BYTES`.
 * - Large change sets are split across several create-tree calls chained by
 *   `base_tree`. See `DEFAULT_TREE_CHUNK_ENTRIES`.
 */

import * as http from "http";
import * as https from "https";
import { compareText } from "./backupPaths";

export const DEFAULT_GITHUB_API = "https://api.github.com";
/** The newest REST API version at the time of writing. */
export const GITHUB_API_VERSION = "2026-03-10";
export const DEFAULT_USER_AGENT = "Magnus-VSCode";
/**
 * The largest file sent inline as text in a create-tree call. GitHub states no
 * limit for inline `content`, but it ends any request that takes more than ten
 * seconds to process, and every inline file is written as a blob inside that
 * one request. 64 KiB covers almost every Lava, XAML, CSS and JSON file Rock
 * holds while keeping each request small; larger files cost one extra
 * create-blob request each.
 */
export const DEFAULT_INLINE_MAX_BYTES = 64 * 1024;
/**
 * Entries per create-tree call. GitHub states no limit for creating a tree
 * (its recursive read is capped at 100,000 entries or 7 MB). 500 keeps one
 * call well inside the ten second processing window and keeps a first backup
 * of a few hundred files to one or two calls.
 */
export const DEFAULT_TREE_CHUNK_ENTRIES = 500;
/** Inline text per create-tree call, for the same reason as above. */
export const DEFAULT_TREE_CHUNK_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MUTATION_INTERVAL_MS = 1000;
export const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 60 * 1000;
export const DEFAULT_MAX_REPOSITORIES = 300;
export const DEFAULT_MAX_BRANCHES = 1000;
const PAGE_SIZE = 100;
const MAX_REDIRECTS = 3;

export type GitHubErrorKind =
    /** 401: no token, or GitHub rejected it. */
    | "unauthorized"
    /** 403 that is not a rate limit: no write access, or a protected branch. */
    | "forbidden"
    /** 404: repository, branch or object not found (or not visible). */
    | "not-found"
    /** The branch moved since it was read, so the update was not a fast-forward. */
    | "not-fast-forward"
    /** 422 for any other reason, such as a branch rule. GitHub's message is included. */
    | "rejected"
    /** 409, for example an empty repository. */
    | "conflict"
    | "rate-limited"
    | "network"
    /** 5xx, or an answer this client could not understand. */
    | "server";

export class GitHubError extends Error {
    public readonly kind: GitHubErrorKind;
    public readonly status: number | null;
    /** GitHub's own message, when it sent one. */
    public readonly githubMessage: string | null;
    /** When a rate limit lifts, if GitHub said. */
    public readonly retryAt: Date | null;

    public constructor(kind: GitHubErrorKind, message: string, status: number | null = null, githubMessage: string | null = null, retryAt: Date | null = null) {
        super(message);
        this.name = "GitHubError";
        this.kind = kind;
        this.status = status;
        this.githubMessage = githubMessage;
        this.retryAt = retryAt;
    }
}

export interface IGitHubClientOptions {
    /** Defaults to https://api.github.com. Tests point it at a stand-in server. */
    baseUrl?: string;
    userAgent?: string;
    apiVersion?: string;
    /** Replaced in tests so waits take no time. */
    sleep?: (ms: number) => Promise<void>;
    now?: () => Date;
    mutationIntervalMs?: number;
    maxRateLimitWaitMs?: number;
    /** Rate-limit retries per request. Default 2. */
    maxRateLimitRetries?: number;
    inlineMaxBytes?: number;
    treeChunkEntries?: number;
    treeChunkBytes?: number;
    timeoutMs?: number;
}

export interface IGitHubUser {
    login: string;
    id: number;
    name: string | null;
    /** The public profile email, or null when the user keeps it private. */
    email: string | null;
}

export interface ICommitIdentity {
    name: string;
    email: string;
}

export interface IGitHubRepository {
    owner: string;
    name: string;
    /** `owner/name`. */
    fullName: string;
    defaultBranch: string;
    private: boolean;
}

export interface IGitHubBranch {
    name: string;
    protected: boolean;
    commitSha: string;
}

export interface IBranchHead {
    commitSha: string;
    treeSha: string;
    protected: boolean;
}

export interface IFolderTree {
    /** Whether the folder exists in the tree. */
    exists: boolean;
    /** Every file under the folder: path relative to it, to blob sha. */
    files: Map<string, string>;
}

/** A change to one file, by its path in the repository. */
export type TreeChange =
    | { path: string; content: Uint8Array }
    | { path: string; remove: true };

export interface ICreateCommitInput {
    message: string;
    tree: string;
    parents: string[];
    author: ICommitIdentity;
    committer: ICommitIdentity;
}

/** The calls `runBackup` needs, so tests can substitute any of them. */
export interface IBackupGitHub {
    getBranchHead(owner: string, repo: string, branch: string): Promise<IBranchHead>;
    getFolderTree(owner: string, repo: string, rootTreeSha: string, folder: string): Promise<IFolderTree>;
    getBlob(owner: string, repo: string, sha: string): Promise<Uint8Array>;
    createTree(owner: string, repo: string, baseTree: string, changes: readonly TreeChange[], onProgress?: (done: number, total: number) => void): Promise<string>;
    createCommit(owner: string, repo: string, commit: ICreateCommitInput): Promise<string>;
    updateBranch(owner: string, repo: string, branch: string, commitSha: string): Promise<void>;
}

/**
 * The identity to commit as: the profile name (or login) and the public email,
 * falling back to GitHub's no-reply address `ID+LOGIN@users.noreply.github.com`
 * so commits still link to the account when the email is private.
 */
export function commitIdentityFor(user: IGitHubUser): ICommitIdentity {
    const name = user.name && user.name.trim() !== "" ? user.name.trim() : user.login;
    const email = user.email && user.email.trim() !== "" ? user.email.trim() : `${user.id}+${user.login}@users.noreply.github.com`;

    return { name, email };
}

type RawResponse = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

type SendOptions = {
    body?: unknown;
    /** Words for a 404, e.g. "the repository owner/repo". */
    what?: string;
};

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The bytes as a string, if they are valid UTF-8 with no NUL; otherwise null. */
function asText(content: Uint8Array): string | null {
    if (content.includes(0)) {
        return null;
    }

    try {
        return UTF8.decode(content);
    }
    catch {
        return null;
    }
}

function header(headers: http.IncomingHttpHeaders, name: string): string | null {
    const value = headers[name];

    return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

function encodePath(value: string): string {
    return value.split("/").map(encodeURIComponent).join("/");
}

function repoBase(owner: string, repo: string): string {
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function describeWait(ms: number): string {
    const minutes = Math.ceil(ms / 60000);

    return ms < 60000 ? "in about a minute" : `in about ${minutes} minutes`;
}

export class GitHubClient implements IBackupGitHub {
    private readonly token: string;
    private readonly origin: string;
    private readonly basePath: string;
    private readonly userAgent: string;
    private readonly apiVersion: string;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly now: () => Date;
    private readonly mutationIntervalMs: number;
    private readonly maxRateLimitWaitMs: number;
    private readonly maxRateLimitRetries: number;
    private readonly inlineMaxBytes: number;
    private readonly treeChunkEntries: number;
    private readonly treeChunkBytes: number;
    private readonly timeoutMs: number;
    private lastMutationAt = 0;

    public constructor(token: string, options: IGitHubClientOptions = {}) {
        const base = new URL(options.baseUrl ?? DEFAULT_GITHUB_API);

        this.token = token;
        this.origin = base.origin;
        this.basePath = base.pathname.replace(/\/+$/, "");
        this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
        this.apiVersion = options.apiVersion ?? GITHUB_API_VERSION;
        this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.now = options.now ?? (() => new Date());
        this.mutationIntervalMs = options.mutationIntervalMs ?? DEFAULT_MUTATION_INTERVAL_MS;
        this.maxRateLimitWaitMs = options.maxRateLimitWaitMs ?? DEFAULT_MAX_RATE_LIMIT_WAIT_MS;
        this.maxRateLimitRetries = options.maxRateLimitRetries ?? 2;
        this.inlineMaxBytes = options.inlineMaxBytes ?? DEFAULT_INLINE_MAX_BYTES;
        this.treeChunkEntries = Math.max(1, options.treeChunkEntries ?? DEFAULT_TREE_CHUNK_ENTRIES);
        this.treeChunkBytes = options.treeChunkBytes ?? DEFAULT_TREE_CHUNK_BYTES;
        this.timeoutMs = options.timeoutMs ?? 60000;
    }

    // #region Transport

    private rawRequest(method: string, url: URL, body: Buffer | undefined): Promise<RawResponse> {
        return new Promise((resolve, reject) => {
            const transport = url.protocol === "http:" ? http : https;
            const headers: Record<string, string | number> = {
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": this.apiVersion,
                "User-Agent": this.userAgent
            };

            if (this.token !== "") {
                headers["Authorization"] = `Bearer ${this.token}`;
            }
            if (body) {
                headers["Content-Type"] = "application/json; charset=utf-8";
                headers["Content-Length"] = body.byteLength;
            }

            const req = transport.request(url, { method, headers, timeout: this.timeoutMs }, res => {
                const chunks: Buffer[] = [];

                res.on("data", chunk => chunks.push(chunk as Buffer));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
                res.on("error", reject);
            });

            req.on("timeout", () => req.destroy(new Error("timed out")));
            req.on("error", reject);
            req.end(body);
        });
    }

    private async paceMutation(method: string): Promise<void> {
        if (method === "GET" || this.mutationIntervalMs <= 0) {
            return;
        }

        const wait = this.lastMutationAt + this.mutationIntervalMs - Date.now();

        if (wait > 0) {
            await this.sleep(wait);
        }
        this.lastMutationAt = Date.now();
    }

    /** How long to wait before retrying a rate-limited answer, or null when it was not one. */
    private rateLimitWait(response: RawResponse, githubMessage: string, attempt: number): number | null {
        if (response.status !== 403 && response.status !== 429) {
            return null;
        }

        const retryAfter = header(response.headers, "retry-after");
        const remaining = header(response.headers, "x-ratelimit-remaining");
        const reset = header(response.headers, "x-ratelimit-reset");

        if (retryAfter !== null && /^\d+$/.test(retryAfter.trim())) {
            return Number(retryAfter.trim()) * 1000;
        }
        if (remaining === "0" && reset !== null && /^\d+$/.test(reset.trim())) {
            return Math.max(0, Number(reset.trim()) * 1000 - this.now().getTime()) + 1000;
        }
        if (response.status === 429 || /rate limit/i.test(githubMessage)) {
            // No timing given: at least a minute, growing on each retry.
            return 60000 * Math.pow(2, attempt);
        }

        return null;
    }

    private async send<T>(method: string, path: string, options: SendOptions = {}): Promise<T> {
        const body = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body), "utf8");
        let url = new URL(`${this.origin}${this.basePath}${path}`);
        let redirects = 0;
        let attempt = 0;

        while (true) {
            await this.paceMutation(method);

            let response: RawResponse;

            try {
                response = await this.rawRequest(method, url, body);
            }
            catch (error) {
                const code = (error as NodeJS.ErrnoException).code;

                throw new GitHubError("network", `Could not reach GitHub at ${url.host}${code ? ` (${code})` : ""}. Check the connection and try again.`);
            }

            if (response.status >= 200 && response.status < 300) {
                if (response.body.byteLength === 0) {
                    return undefined as unknown as T;
                }
                try {
                    return JSON.parse(response.body.toString("utf8")) as T;
                }
                catch {
                    throw new GitHubError("server", "GitHub sent an answer Magnus could not read.", response.status);
                }
            }

            const location = header(response.headers, "location");

            if ([301, 302, 307, 308].includes(response.status) && location && method === "GET" && redirects < MAX_REDIRECTS) {
                const next = new URL(location, url);

                // The token only ever goes to the API origin it was given for.
                if (next.origin !== this.origin) {
                    throw new GitHubError("server", `GitHub redirected to ${next.host}, which Magnus will not follow.`, response.status);
                }
                url = next;
                redirects++;
                continue;
            }

            const githubMessage = this.messageOf(response.body);
            const wait = this.rateLimitWait(response, githubMessage ?? "", attempt);

            if (wait !== null) {
                if (wait <= this.maxRateLimitWaitMs && attempt < this.maxRateLimitRetries) {
                    attempt++;
                    await this.sleep(wait);
                    continue;
                }

                const retryAt = new Date(this.now().getTime() + wait);

                throw new GitHubError("rate-limited", `GitHub is limiting requests right now. Try again ${describeWait(wait)}.`, response.status, githubMessage, retryAt);
            }

            throw this.errorFor(response.status, githubMessage, options.what ?? "what was asked for");
        }
    }

    private messageOf(body: Buffer): string | null {
        try {
            const parsed = JSON.parse(body.toString("utf8")) as { message?: unknown; errors?: unknown };
            const parts: string[] = [];

            if (typeof parsed.message === "string") {
                parts.push(parsed.message);
            }
            if (Array.isArray(parsed.errors)) {
                for (const e of parsed.errors) {
                    const text = typeof e === "string" ? e : e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string" ? (e as { message: string }).message : null;

                    if (text) {
                        parts.push(text);
                    }
                }
            }

            const message = parts.join(" ").replace(/\s+/g, " ").trim();

            return message === "" ? null : message.substring(0, 300);
        }
        catch {
            return null;
        }
    }

    private errorFor(status: number, githubMessage: string | null, what: string): GitHubError {
        const said = githubMessage ? ` GitHub said: ${githubMessage.replace(/\.$/, "")}.` : "";

        switch (status) {
            case 401:
                return new GitHubError("unauthorized", "GitHub did not accept the sign-in. Sign in to GitHub again, then retry.", status, githubMessage);
            case 403:
                return new GitHubError("forbidden", `GitHub refused the change. Check that you can push to this repository and that the branch accepts direct commits.${said}`, status, githubMessage);
            case 404:
                return new GitHubError("not-found", `GitHub could not find ${what}. Check the name, and that your GitHub account can see it.`, status, githubMessage);
            case 409:
                return new GitHubError("conflict", `GitHub could not do this right now.${said}`, status, githubMessage);
            case 422:
                if (githubMessage && /fast[\s-]?forward/i.test(githubMessage)) {
                    return new GitHubError("not-fast-forward", "The branch changed on GitHub while the backup was being prepared.", status, githubMessage);
                }
                return new GitHubError("rejected", `GitHub rejected the change.${said}`, status, githubMessage);
            default:
                return new GitHubError("server", `GitHub had a problem (status ${status}). Try again in a moment.${said}`, status, githubMessage);
        }
    }

    // #endregion

    // #region Account and repositories

    public async getUser(): Promise<IGitHubUser> {
        const user = await this.send<{ login: string; id: number; name?: string | null; email?: string | null }>("GET", "/user", { what: "your GitHub account" });

        return { login: user.login, id: user.id, name: user.name ?? null, email: user.email ?? null };
    }

    /** The signed-in user's commit identity; see `commitIdentityFor`. */
    public async getCommitIdentity(): Promise<ICommitIdentity> {
        return commitIdentityFor(await this.getUser());
    }

    /**
     * Repositories the user can push to and that are not archived, most
     * recently pushed first, at most `max` of them.
     */
    public async listPushableRepositories(max: number = DEFAULT_MAX_REPOSITORIES): Promise<IGitHubRepository[]> {
        // GitHub's snake_case fields are read by key so the naming rule stays on.
        type Raw = { name: string; owner: { login: string }; private: boolean; archived?: boolean; permissions?: { push?: boolean } } & Record<string, unknown>;
        const result: IGitHubRepository[] = [];
        const maxPages = Math.ceil(max / PAGE_SIZE) + 5;

        for (let page = 1; page <= maxPages && result.length < max; page++) {
            const batch = await this.send<Raw[]>("GET", `/user/repos?per_page=${PAGE_SIZE}&page=${page}&sort=pushed`, { what: "your repositories" });

            for (const raw of batch) {
                if (raw.permissions?.push && !raw.archived && result.length < max) {
                    result.push({ owner: raw.owner.login, name: raw.name, fullName: String(raw["full_name"]), defaultBranch: String(raw["default_branch"]), private: raw.private === true });
                }
            }
            if (batch.length < PAGE_SIZE) {
                break;
            }
        }

        return result;
    }

    /** Branches of a repository, sorted by name, at most `max`. */
    public async listBranches(owner: string, repo: string, max: number = DEFAULT_MAX_BRANCHES): Promise<IGitHubBranch[]> {
        type Raw = { name: string; protected?: boolean; commit: { sha: string } };
        const result: IGitHubBranch[] = [];

        for (let page = 1; result.length < max; page++) {
            const batch = await this.send<Raw[]>("GET", `${repoBase(owner, repo)}/branches?per_page=${PAGE_SIZE}&page=${page}`, { what: `the repository ${owner}/${repo}` });

            for (const raw of batch.slice(0, max - result.length)) {
                result.push({ name: raw.name, protected: raw.protected === true, commitSha: raw.commit.sha });
            }
            if (batch.length < PAGE_SIZE) {
                break;
            }
        }

        return result.sort((a, b) => compareText(a.name, b.name));
    }

    // #endregion

    // #region Reading

    public async getBranchHead(owner: string, repo: string, branch: string): Promise<IBranchHead> {
        type Raw = { protected?: boolean; commit: { sha: string; commit: { tree: { sha: string } } } };
        const raw = await this.send<Raw>("GET", `${repoBase(owner, repo)}/branches/${encodePath(branch)}`, { what: `the branch ${branch} in ${owner}/${repo}` });

        return { commitSha: raw.commit.sha, treeSha: raw.commit.commit.tree.sha, protected: raw.protected === true };
    }

    private async readTree(owner: string, repo: string, sha: string, recursive: boolean): Promise<{ truncated: boolean; tree: { path: string; type: string; sha: string }[] }> {
        type Raw = { truncated?: boolean; tree: { path: string; type: string; sha: string }[] };
        const raw = await this.send<Raw>("GET", `${repoBase(owner, repo)}/git/trees/${encodeURIComponent(sha)}${recursive ? "?recursive=1" : ""}`, { what: `a folder in ${owner}/${repo}` });

        return { truncated: raw.truncated === true, tree: Array.isArray(raw.tree) ? raw.tree : [] };
    }

    /** Every blob under a tree, read recursively, walking subtrees when a read is truncated. */
    private async collect(owner: string, repo: string, sha: string, prefix: string, into: Map<string, string>): Promise<void> {
        const full = await this.readTree(owner, repo, sha, true);

        if (!full.truncated) {
            for (const entry of full.tree) {
                if (entry.type === "blob") {
                    into.set(`${prefix}${entry.path}`, entry.sha);
                }
            }
            return;
        }

        // Too big for one recursive read: take this level, then each subtree.
        const level = await this.readTree(owner, repo, sha, false);

        for (const entry of level.tree) {
            if (entry.type === "blob") {
                into.set(`${prefix}${entry.path}`, entry.sha);
            }
            else if (entry.type === "tree") {
                await this.collect(owner, repo, entry.sha, `${prefix}${entry.path}/`, into);
            }
        }
    }

    /**
     * The files under `folder` (a repository path, "" for the top) in the tree
     * `rootTreeSha`. Walks down one level per folder segment, so nothing
     * outside the folder is listed.
     */
    public async getFolderTree(owner: string, repo: string, rootTreeSha: string, folder: string): Promise<IFolderTree> {
        let sha = rootTreeSha;

        for (const segment of folder === "" ? [] : folder.split("/")) {
            const level = await this.readTree(owner, repo, sha, false);
            const entry = level.tree.find(e => e.path === segment);

            if (!entry) {
                return { exists: false, files: new Map() };
            }
            if (entry.type !== "tree") {
                throw new GitHubError("conflict", `The repository has a file named ${segment} where the backup folder ${folder} should be.`);
            }
            sha = entry.sha;
        }

        const files = new Map<string, string>();

        await this.collect(owner, repo, sha, "", files);

        return { exists: true, files };
    }

    public async getBlob(owner: string, repo: string, sha: string): Promise<Uint8Array> {
        const raw = await this.send<{ content: string; encoding: string }>("GET", `${repoBase(owner, repo)}/git/blobs/${encodeURIComponent(sha)}`, { what: `a file in ${owner}/${repo}` });

        return raw.encoding === "base64"
            ? new Uint8Array(Buffer.from(raw.content.replace(/\s+/g, ""), "base64"))
            : new Uint8Array(Buffer.from(raw.content, "utf8"));
    }

    // #endregion

    // #region Writing

    public async createBlob(owner: string, repo: string, content: Uint8Array): Promise<string> {
        const raw = await this.send<{ sha: string }>("POST", `${repoBase(owner, repo)}/git/blobs`, {
            body: { content: Buffer.from(content).toString("base64"), encoding: "base64" },
            what: `the repository ${owner}/${repo}`
        });

        return raw.sha;
    }

    /**
     * A new tree: `baseTree` with `changes` applied, returned as its sha.
     * Removing a path the base tree lacks is an error on GitHub's side, so the
     * caller passes only removals of files it saw. With no changes the base
     * tree itself is returned.
     */
    public async createTree(owner: string, repo: string, baseTree: string, changes: readonly TreeChange[], onProgress?: (done: number, total: number) => void): Promise<string> {
        type Entry = { path: string; mode: "100644"; type: "blob"; sha?: string | null; content?: string };
        const entries: { entry: Entry; inlineBytes: number }[] = [];
        let done = 0;

        for (const change of changes) {
            if ("remove" in change) {
                entries.push({ entry: { path: change.path, mode: "100644", type: "blob", sha: null }, inlineBytes: 0 });
            }
            else {
                const text = change.content.byteLength <= this.inlineMaxBytes ? asText(change.content) : null;

                if (text !== null) {
                    entries.push({ entry: { path: change.path, mode: "100644", type: "blob", content: text }, inlineBytes: change.content.byteLength });
                }
                else {
                    entries.push({ entry: { path: change.path, mode: "100644", type: "blob", sha: await this.createBlob(owner, repo, change.content) }, inlineBytes: 0 });
                }
            }
            onProgress?.(++done, changes.length);
        }

        let tree = baseTree;
        let index = 0;

        while (index < entries.length) {
            const chunk: Entry[] = [];
            let bytes = 0;

            while (index < entries.length && chunk.length < this.treeChunkEntries
                && (chunk.length === 0 || bytes + entries[index].inlineBytes <= this.treeChunkBytes)) {
                bytes += entries[index].inlineBytes;
                chunk.push(entries[index].entry);
                index++;
            }

            const raw = await this.send<{ sha: string }>("POST", `${repoBase(owner, repo)}/git/trees`, {
                body: { base_tree: tree, tree: chunk },
                what: `the repository ${owner}/${repo}`
            });

            tree = raw.sha;
        }

        return tree;
    }

    public async createCommit(owner: string, repo: string, commit: ICreateCommitInput): Promise<string> {
        const raw = await this.send<{ sha: string }>("POST", `${repoBase(owner, repo)}/git/commits`, {
            body: {
                message: commit.message,
                tree: commit.tree,
                parents: commit.parents,
                author: { name: commit.author.name, email: commit.author.email },
                committer: { name: commit.committer.name, email: commit.committer.email }
            },
            what: `the repository ${owner}/${repo}`
        });

        return raw.sha;
    }

    /** Move a branch to `commitSha`. Fast-forward only: `force` is always false. */
    public async updateBranch(owner: string, repo: string, branch: string, commitSha: string): Promise<void> {
        await this.send<unknown>("PATCH", `${repoBase(owner, repo)}/git/refs/heads/${encodePath(branch)}`, {
            body: { sha: commitSha, force: false },
            what: `the branch ${branch} in ${owner}/${repo}`
        });
    }

    // #endregion
}
