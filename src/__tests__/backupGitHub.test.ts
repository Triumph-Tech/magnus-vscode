import { createHash } from "crypto";
import * as http from "http";
import { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serializeBackupManifest } from "../core/backup/backupManifest";
import { gitBlobSha, sha256Hex } from "../core/backup/gitSha";
import { commitIdentityFor, GitHubClient, GitHubError, IGitHubClientOptions } from "../core/backup/gitHubClient";
import { IBackupSourceFile, IRunBackupInput, MAGNUS_IDENTITY, runBackup } from "../core/backup/runBackup";
import { BackupDescriptor, FetchChildren, listRootFiles, queuedReads } from "../core/backup/backupSource";
import type { JournalEntry } from "../core/pendingStore";

/**
 * A stand-in for the parts of GitHub's REST API that Backup to GitHub calls:
 * the user, repository and branch listings, and Git's trees, blobs, commits
 * and refs. Objects live in memory. Blob ids are real Git blob shas, so the
 * planner's comparisons work as they do against GitHub; tree and commit ids
 * are just stable hashes. Requests without the token get 401.
 */

const TOKEN = "ghp_secret_token_value";
const OWNER = "triumph";
const REPO = "backups";
const SERVER = "https://rock.example.org";
const DEVELOPER = { name: "Jay Dev", email: "42+jay@users.noreply.github.com" };

type TreeEntry = { name: string; type: "blob" | "tree"; sha: string };
type Commit = { tree: string; parents: string[]; message: string; author: { name: string; email: string }; committer: { name: string; email: string } };
type Logged = { method: string; path: string; body: unknown; headers: http.IncomingHttpHeaders };

class FakeGitHub {
    public blobs = new Map<string, Buffer>();
    public trees = new Map<string, TreeEntry[]>();
    public commits = new Map<string, Commit>();
    public refs = new Map<string, string>();
    public protectedBranches = new Set<string>();
    public log: Logged[] = [];
    /** Recursive tree reads with more entries than this come back truncated. */
    public truncateOver = Number.POSITIVE_INFINITY;
    /** Run once before the next ref update is checked. */
    public beforeRefUpdate: (() => void) | null = null;
    /** Answers to send before handling requests normally. */
    public scripted: { status: number; headers?: Record<string, string>; body: unknown }[] = [];
    public repos: unknown[] = [];

    public putBlob(content: Buffer): string {
        const sha = gitBlobSha(content);

        this.blobs.set(sha, content);
        return sha;
    }

    private putTree(entries: TreeEntry[]): string {
        const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : 1));
        const sha = createHash("sha1").update(`tree ${JSON.stringify(sorted)}`).digest("hex");

        this.trees.set(sha, sorted);
        return sha;
    }

    /** Every blob under a tree, by full path. */
    public flatten(treeSha: string, prefix: string = "", into: Map<string, string> = new Map()): Map<string, string> {
        for (const entry of this.trees.get(treeSha) ?? []) {
            if (entry.type === "blob") {
                into.set(`${prefix}${entry.name}`, entry.sha);
            }
            else {
                this.flatten(entry.sha, `${prefix}${entry.name}/`, into);
            }
        }
        return into;
    }

    /** Build nested trees from full paths. */
    public buildTree(files: Map<string, string>): string {
        const build = (prefix: string): string => {
            const entries: TreeEntry[] = [];
            const folders = new Set<string>();

            for (const [path, sha] of files) {
                if (!path.startsWith(prefix)) {
                    continue;
                }
                const rest = path.substring(prefix.length);
                const slash = rest.indexOf("/");

                if (slash === -1) {
                    entries.push({ name: rest, type: "blob", sha });
                }
                else {
                    folders.add(rest.substring(0, slash));
                }
            }
            for (const folder of folders) {
                entries.push({ name: folder, type: "tree", sha: build(`${prefix}${folder}/`) });
            }
            return this.putTree(entries);
        };

        return build("");
    }

    public putCommit(commit: Commit): string {
        const sha = createHash("sha1").update(`commit ${JSON.stringify(commit)}`).digest("hex");

        this.commits.set(sha, commit);
        return sha;
    }

    /** Seed a branch with files given as text. */
    public seed(branch: string, files: Record<string, string>): string {
        const map = new Map(Object.entries(files).map(([path, text]) => [path, this.putBlob(Buffer.from(text, "utf8"))]));
        const parent = this.refs.get(branch);
        const sha = this.putCommit({ tree: this.buildTree(map), parents: parent ? [parent] : [], message: "seed", author: DEVELOPER, committer: DEVELOPER });

        this.refs.set(branch, sha);
        return sha;
    }

    /** Commit on top of a branch, the way a teammate would. */
    public commitOnTop(branch: string, changes: Record<string, string>): string {
        const head = this.commits.get(this.refs.get(branch)!)!;
        const files = this.flatten(head.tree);

        for (const [path, text] of Object.entries(changes)) {
            files.set(path, this.putBlob(Buffer.from(text, "utf8")));
        }

        const sha = this.putCommit({ tree: this.buildTree(files), parents: [this.refs.get(branch)!], message: "teammate", author: DEVELOPER, committer: DEVELOPER });

        this.refs.set(branch, sha);
        return sha;
    }

    public files(branch: string = "main"): Map<string, string> {
        const head = this.commits.get(this.refs.get(branch)!)!;
        const out = new Map<string, string>();

        for (const [path, sha] of this.flatten(head.tree)) {
            out.set(path, this.blobs.get(sha)!.toString("utf8"));
        }
        return out;
    }

    public head(branch: string = "main"): Commit {
        return this.commits.get(this.refs.get(branch)!)!;
    }

    private isAncestor(ancestor: string, of: string): boolean {
        const queue = [of];

        while (queue.length > 0) {
            const sha = queue.shift()!;

            if (sha === ancestor) {
                return true;
            }
            queue.push(...(this.commits.get(sha)?.parents ?? []));
        }
        return false;
    }

    public handle(method: string, url: URL, body: unknown): { status: number; headers?: Record<string, string>; body: unknown } {
        const path = url.pathname;
        const repoPrefix = `/repos/${OWNER}/${REPO}`;
        const page = Number(url.searchParams.get("page") ?? "1");
        const perPage = Number(url.searchParams.get("per_page") ?? "30");
        let match: RegExpExecArray | null;

        if (method === "GET" && path === "/user") {
            return { status: 200, body: { login: "jay", id: 42, name: "Jay Dev", email: null } };
        }
        if (method === "GET" && path === "/user/repos") {
            return { status: 200, body: this.repos.slice((page - 1) * perPage, page * perPage) };
        }
        if (!path.startsWith(`${repoPrefix}/`)) {
            return { status: 404, body: { message: "Not Found" } };
        }

        const rest = decodeURIComponent(path.substring(repoPrefix.length));

        if (method === "GET" && rest === "/branches") {
            const all = [...this.refs.keys()].sort().map(name => ({ name, protected: this.protectedBranches.has(name), commit: { sha: this.refs.get(name) } }));

            return { status: 200, body: all.slice((page - 1) * perPage, page * perPage) };
        }
        if (method === "GET" && (match = /^\/branches\/(.+)$/.exec(rest))) {
            const sha = this.refs.get(match[1]);

            return sha
                ? { status: 200, body: { name: match[1], protected: this.protectedBranches.has(match[1]), commit: { sha, commit: { tree: { sha: this.commits.get(sha)!.tree } } } } }
                : { status: 404, body: { message: "Branch not found" } };
        }
        if (method === "GET" && (match = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest))) {
            if (!this.trees.has(match[1])) {
                return { status: 404, body: { message: "Not Found" } };
            }
            if (!url.searchParams.has("recursive")) {
                return { status: 200, body: { sha: match[1], truncated: false, tree: this.trees.get(match[1])!.map(e => ({ path: e.name, type: e.type, sha: e.sha, mode: e.type === "tree" ? "040000" : "100644" })) } };
            }

            const all: { path: string; type: string; sha: string }[] = [];
            const walk = (sha: string, prefix: string): void => {
                for (const e of this.trees.get(sha)!) {
                    all.push({ path: `${prefix}${e.name}`, type: e.type, sha: e.sha });
                    if (e.type === "tree") {
                        walk(e.sha, `${prefix}${e.name}/`);
                    }
                }
            };

            walk(match[1], "");
            return all.length > this.truncateOver
                ? { status: 200, body: { sha: match[1], truncated: true, tree: all.slice(0, this.truncateOver) } }
                : { status: 200, body: { sha: match[1], truncated: false, tree: all } };
        }
        if (method === "GET" && (match = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest))) {
            const blob = this.blobs.get(match[1]);

            return blob ? { status: 200, body: { sha: match[1], encoding: "base64", content: blob.toString("base64").replace(/(.{60})/g, "$1\n") } } : { status: 404, body: { message: "Not Found" } };
        }
        if (method === "POST" && rest === "/git/blobs") {
            const b = body as { content: string; encoding: string };

            return { status: 201, body: { sha: this.putBlob(Buffer.from(b.content, b.encoding === "base64" ? "base64" : "utf8")) } };
        }
        if (method === "POST" && rest === "/git/trees") {
            const b = body as Record<string, unknown> & { tree: { path: string; mode: string; type: string; sha?: string | null; content?: string }[] };
            const baseTree = typeof b["base_tree"] === "string" ? b["base_tree"] : null;
            const files = baseTree ? this.flatten(baseTree) : new Map<string, string>();

            for (const entry of b.tree) {
                if (entry.sha !== undefined && entry.content !== undefined) {
                    return { status: 422, body: { message: "Use sha or content, not both" } };
                }
                if (entry.content !== undefined) {
                    files.set(entry.path, this.putBlob(Buffer.from(entry.content, "utf8")));
                }
                else if (entry.sha === null) {
                    if (!files.delete(entry.path)) {
                        return { status: 422, body: { message: `Could not delete ${entry.path}: not found` } };
                    }
                }
                else if (entry.sha && this.blobs.has(entry.sha)) {
                    files.set(entry.path, entry.sha);
                }
                else {
                    return { status: 422, body: { message: "tree.sha is not a valid blob" } };
                }
            }
            return { status: 201, body: { sha: this.buildTree(files), truncated: false, tree: [] } };
        }
        if (method === "POST" && rest === "/git/commits") {
            const b = body as Commit;

            if (!this.trees.has(b.tree) || b.parents.some(p => !this.commits.has(p))) {
                return { status: 422, body: { message: "Invalid tree or parent" } };
            }
            return { status: 201, body: { sha: this.putCommit({ tree: b.tree, parents: b.parents, message: b.message, author: b.author, committer: b.committer }) } };
        }
        if (method === "PATCH" && (match = /^\/git\/refs\/heads\/(.+)$/.exec(rest))) {
            const b = body as { sha: string; force?: boolean };
            const branch = match[1];

            this.beforeRefUpdate?.();
            this.beforeRefUpdate = null;

            if (this.protectedBranches.has(branch)) {
                return { status: 403, body: { message: "Protected branch update failed for refs/heads/main.", documentation_url: "https://docs.github.com" } };
            }
            if (!this.refs.has(branch)) {
                return { status: 422, body: { message: "Reference does not exist" } };
            }
            if (!b.force && !this.isAncestor(this.refs.get(branch)!, b.sha)) {
                return { status: 422, body: { message: "Update is not a fast forward" } };
            }
            this.refs.set(branch, b.sha);
            return { status: 200, body: { ref: `refs/heads/${branch}`, object: { sha: b.sha } } };
        }

        return { status: 404, body: { message: "Not Found" } };
    }
}

let fake: FakeGitHub;
let server: http.Server;
let baseUrl: string;
let sleeps: number[];

beforeEach(async () => {
    fake = new FakeGitHub();
    sleeps = [];
    server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];

        req.on("data", chunk => chunks.push(chunk as Buffer));
        req.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const body = text === "" ? undefined : JSON.parse(text);
            const url = new URL(req.url!, "http://localhost");

            fake.log.push({ method: req.method!, path: `${url.pathname}${url.search}`, body, headers: req.headers });

            const answer = req.headers.authorization !== `Bearer ${TOKEN}`
                ? { status: 401, body: { message: "Bad credentials" } }
                : fake.scripted.shift() ?? fake.handle(req.method!, url, body);

            res.writeHead(answer.status, { "Content-Type": "application/json", ...(answer.headers ?? {}) }).end(JSON.stringify(answer.body));
        });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    await new Promise(resolve => server.close(resolve));
});

function client(options: IGitHubClientOptions = {}, token: string = TOKEN): GitHubClient {
    return new GitHubClient(token, {
        baseUrl,
        mutationIntervalMs: 0,
        sleep: async ms => {
 sleeps.push(ms); 
},
        ...options
    });
}

async function caught(promise: Promise<unknown>): Promise<GitHubError> {
    try {
        await promise;
    }
    catch (error) {
        expect(error).toBeInstanceOf(GitHubError);
        return error as GitHubError;
    }
    throw new Error("expected a GitHubError");
}

describe("GitHubClient", () => {
    it("reads the user and sends the recommended headers", async () => {
        const user = await client().getUser();
        const request = fake.log[0];

        expect(user).toEqual({ login: "jay", id: 42, name: "Jay Dev", email: null });
        expect(request.headers.accept).toBe("application/vnd.github+json");
        expect(request.headers["x-github-api-version"]).toBe("2026-03-10");
        expect(request.headers["user-agent"]).toBe("Magnus-VSCode");
    });

    it("falls back to the no-reply address for a private email", () => {
        expect(commitIdentityFor({ login: "jay", id: 42, name: null, email: null })).toEqual({ name: "jay", email: "42+jay@users.noreply.github.com" });
        expect(commitIdentityFor({ login: "jay", id: 42, name: "Jay", email: "jay@example.org" })).toEqual({ name: "Jay", email: "jay@example.org" });
    });

    it("reports a rejected token plainly and never repeats it", async () => {
        const error = await caught(client({}, "ghp_wrong_token").getUser());

        expect(error.kind).toBe("unauthorized");
        expect(error.message).toBe("GitHub did not accept the sign-in. Sign in to GitHub again, then retry.");
        expect(error.message).not.toContain("ghp_");
    });

    it("lists repositories the user can push to across pages", async () => {
        fake.repos = Array.from({ length: 150 }, (_, i) => ({
            name: `r${i}`,
            full_name: `o/r${i}`,
            owner: { login: "o" },
            default_branch: "main",
            private: true,
            archived: i === 1,
            permissions: { push: i % 2 === 0 || i === 1, pull: true }
        }));

        const repos = await client().listPushableRepositories();

        expect(repos).toHaveLength(75);
        expect(repos[0]).toEqual({ owner: "o", name: "r0", fullName: "o/r0", defaultBranch: "main", private: true });
        expect(repos.some(r => r.name === "r1")).toBe(false);
        expect(fake.log.map(l => l.path)).toEqual(["/user/repos?per_page=100&page=1&sort=pushed", "/user/repos?per_page=100&page=2&sort=pushed"]);
    });

    it("caps the repository list", async () => {
        fake.repos = Array.from({ length: 250 }, (_, i) => ({ name: `r${i}`, full_name: `o/r${i}`, owner: { login: "o" }, default_branch: "main", private: false, permissions: { push: true } }));

        expect(await client().listPushableRepositories(120)).toHaveLength(120);
        expect(fake.log).toHaveLength(2);
    });

    it("lists branches and reads a branch head", async () => {
        fake.seed("main", { "a.txt": "a" });
        fake.seed("feature/x", { "b.txt": "b" });
        fake.protectedBranches.add("main");

        const branches = await client().listBranches(OWNER, REPO);
        const head = await client().getBranchHead(OWNER, REPO, "feature/x");

        expect(branches.map(b => [b.name, b.protected])).toEqual([["feature/x", false], ["main", true]]);
        expect(head.commitSha).toBe(fake.refs.get("feature/x"));
        expect(head.treeSha).toBe(fake.commits.get(head.commitSha)!.tree);
    });

    it("says plainly when a branch is not there", async () => {
        fake.seed("main", { "a.txt": "a" });

        const error = await caught(client().getBranchHead(OWNER, REPO, "nope"));

        expect(error.kind).toBe("not-found");
        expect(error.message).toBe(`GitHub could not find the branch nope in ${OWNER}/${REPO}. Check the name, and that your GitHub account can see it.`);
    });

    it("waits for retry-after and then retries", async () => {
        fake.scripted.push({ status: 429, headers: { "retry-after": "3" }, body: { message: "You have exceeded a secondary rate limit." } });

        expect((await client().getUser()).login).toBe("jay");
        expect(sleeps).toEqual([3000]);
    });

    it("waits for the primary limit reset when it is near", async () => {
        const now = new Date("2026-12-04T12:00:00Z");

        fake.scripted.push({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now.getTime() / 1000 + 10) }, body: { message: "API rate limit exceeded" } });

        await client({ now: () => now }).getUser();
        expect(sleeps).toEqual([11000]);
    });

    it("gives up with a time to retry when the wait is too long", async () => {
        const now = new Date("2026-12-04T12:00:00Z");

        fake.scripted.push({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now.getTime() / 1000 + 600) }, body: { message: "API rate limit exceeded" } });

        const error = await caught(client({ now: () => now }).getUser());

        expect(error.kind).toBe("rate-limited");
        expect(error.message).toBe("GitHub is limiting requests right now. Try again in about 11 minutes.");
        expect(error.retryAt?.getTime()).toBe(now.getTime() + 601000);
        expect(sleeps).toEqual([]);
    });

    it("backs off on a secondary limit with no timing, within the bound", async () => {
        for (let i = 0; i < 3; i++) {
            fake.scripted.push({ status: 403, body: { message: "You have exceeded a secondary rate limit." } });
        }

        const error = await caught(client({ maxRateLimitWaitMs: 120000 }).getUser());

        expect(sleeps).toEqual([60000, 120000]);
        expect(error.kind).toBe("rate-limited");
    });

    it("reports a network failure plainly", async () => {
        const closed = http.createServer();

        await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
        const port = (closed.address() as AddressInfo).port;

        await new Promise(resolve => closed.close(resolve));

        const error = await caught(new GitHubClient(TOKEN, { baseUrl: `http://127.0.0.1:${port}` }).getUser());

        expect(error.kind).toBe("network");
        expect(error.message).toMatch(/^Could not reach GitHub at 127\.0\.0\.1:\d+/);
    });

    it("reads every file under a folder even when a recursive read is truncated", async () => {
        const files: Record<string, string> = { "outside.txt": "o" };

        for (let i = 0; i < 6; i++) {
            files[`base/a/f${i}.txt`] = `a${i}`;
            files[`base/b/c/g${i}.txt`] = `b${i}`;
        }
        fake.seed("main", files);
        fake.truncateOver = 5;

        const head = await client().getBranchHead(OWNER, REPO, "main");
        const tree = await client().getFolderTree(OWNER, REPO, head.treeSha, "base");

        expect(tree.exists).toBe(true);
        expect(tree.files.size).toBe(12);
        expect(tree.files.get("b/c/g5.txt")).toBe(gitBlobSha(Buffer.from("b5")));
        expect(tree.files.has("outside.txt")).toBe(false);
        expect(fake.log.some(l => l.path.includes("/git/trees/") && !l.path.includes("recursive"))).toBe(true);
    });

    it("reports a missing folder as empty", async () => {
        fake.seed("main", { "a.txt": "a" });

        const head = await client().getBranchHead(OWNER, REPO, "main");

        expect(await client().getFolderTree(OWNER, REPO, head.treeSha, "x/y")).toEqual({ exists: false, files: new Map() });
    });

    it("sends small text inline and uploads binary or large files as blobs", async () => {
        fake.seed("main", { "keep.txt": "k" });

        const c = client({ inlineMaxBytes: 10 });
        const head = await c.getBranchHead(OWNER, REPO, "main");
        const binary = new Uint8Array([0, 1, 2, 255]);
        const tree = await c.createTree(OWNER, REPO, head.treeSha, [
            { path: "small.txt", content: new Uint8Array(Buffer.from("hi")) },
            { path: "big.txt", content: new Uint8Array(Buffer.from("0123456789abc")) },
            { path: "bin.dat", content: binary }
        ]);
        const posted = fake.log.find(l => l.path.endsWith("/git/trees"))!.body as { tree: { path: string; content?: string; sha?: string }[] };

        expect(fake.log.filter(l => l.path.endsWith("/git/blobs"))).toHaveLength(2);
        expect(posted.tree.find(e => e.path === "small.txt")).toMatchObject({ content: "hi" });
        expect(posted.tree.find(e => e.path === "bin.dat")).toMatchObject({ sha: gitBlobSha(binary) });
        expect([...fake.flatten(tree).keys()].sort()).toEqual(["big.txt", "bin.dat", "keep.txt", "small.txt"]);
    });

    it("splits a large change set across chained create-tree calls", async () => {
        fake.seed("main", { "keep.txt": "k" });

        const c = client({ treeChunkEntries: 3 });
        const head = await c.getBranchHead(OWNER, REPO, "main");
        const changes = Array.from({ length: 7 }, (_, i) => ({ path: `d/f${i}.txt`, content: new Uint8Array(Buffer.from(`f${i}`)) }));
        const tree = await c.createTree(OWNER, REPO, head.treeSha, changes);
        const calls = fake.log.filter(l => l.path.endsWith("/git/trees")).map(l => l.body as Record<string, unknown> & { tree: unknown[] });

        expect(calls.map(b => b.tree.length)).toEqual([3, 3, 1]);
        expect(calls[0]["base_tree"]).toBe(head.treeSha);
        expect(calls[1]["base_tree"]).not.toBe(head.treeSha);
        expect(fake.flatten(tree).size).toBe(8);
    });

    it("never forces a branch update", async () => {
        fake.seed("main", { "a.txt": "a" });

        const c = client();
        const head = await c.getBranchHead(OWNER, REPO, "main");
        const commit = await c.createCommit(OWNER, REPO, { message: "m", tree: head.treeSha, parents: [head.commitSha], author: DEVELOPER, committer: DEVELOPER });

        await c.updateBranch(OWNER, REPO, "main", commit);
        expect(fake.log[fake.log.length - 1].body).toEqual({ sha: commit, force: false });
    });
});

// #region runBackup

const APP_ROOT = ["Mobile Apps", "Sandbox - Jay", "App - Jays Junkyard"];
const APP_PATH = "Mobile Apps/Sandbox - Jay/App - Jays Junkyard";
const BASE = "rock";

type ServerItem = { segments: string[]; fileName: string; text: string };

let serverItems: Map<string, ServerItem>;

function url(id: string): string {
    return `${SERVER}/api/TriumphTech/Magnus/mobileapps/1/${id}`;
}

function item(id: string, segments: string[], text: string, fileName: string = "content.lava"): void {
    serverItems.set(url(id), { segments: [...APP_ROOT, ...segments], fileName, text });
}

/** Content URLs read from the server, in order, by `sources`. */
let reads: string[];

function fingerprints(text: string): { sha256: string; blobSha: string } {
    const bytes = Buffer.from(text, "utf8");

    return { sha256: sha256Hex(bytes), blobSha: gitBlobSha(bytes) };
}

/**
 * The server's files. With `hashes`, each carries the sha256 a bulk listing
 * with `?detail=hash` reports; `hashOf` overrides one file's reported hash
 * (null for none), as a server that could not read it, or that changed it
 * after listing, would.
 */
function sources(options: { hashes?: boolean; hashOf?: Record<string, string | null> } = {}): IBackupSourceFile[] {
    return [...serverItems.entries()].map(([contentUrl, i]) => {
        const id = contentUrl.split("/").pop()!;
        const override = options.hashOf && id in options.hashOf ? options.hashOf[id] : undefined;
        const sha256 = override !== undefined ? override : options.hashes ? sha256Hex(Buffer.from(i.text, "utf8")) : null;
        const file: IBackupSourceFile = {
            displaySegments: i.segments,
            fileName: i.fileName,
            contentUrl,
            read: async () => {
                reads.push(contentUrl);
                return new Uint8Array(Buffer.from(i.text, "utf8"));
            }
        };

        if (sha256) {
            file.sha256 = sha256;
        }
        return file;
    });
}

function journalFor(id: string, text: string, note?: string): JournalEntry {
    return { at: "2026-12-04T18:00:00.000Z", contentUrl: url(id), displayPath: `/x/${id}`, fingerprint: sha256Hex(Buffer.from(text, "utf8")), via: "push", note };
}

function backup(overrides: Partial<IRunBackupInput> = {}, clientOptions: IGitHubClientOptions = {}): { input: IRunBackupInput; confirms: string[] } {
    const confirms: string[] = [];
    const input: IRunBackupInput = {
        github: client(clientOptions),
        target: { owner: OWNER, repo: REPO, branch: "main", baseFolder: `/${BASE}/` },
        serverUrl: SERVER,
        scopeRoots: [APP_ROOT],
        files: sources(),
        journal: [],
        developer: DEVELOPER,
        confirm: async summary => {
 confirms.push(summary); return true; 
},
        ...overrides
    };

    return { input, confirms };
}

function mutations(): Logged[] {
    return fake.log.filter(l => l.method !== "GET");
}

describe("runBackup", () => {
    beforeEach(() => {
        reads = [];
        serverItems = new Map();
        item("home", ["Pages", "Home", "Content"], "<Home />", "content.xaml");
        item("block", ["Blocks", "[Main] Content - Content", "Content"], "{% raw %}hello{% endraw %}");
        fake.seed("main", { "README.md": "# Backups\n" });
    });

    it("backs up into an empty folder in one catch-up commit with the manifest", async () => {
        const { input, confirms } = backup();
        const result = await runBackup(input);
        const files = fake.files();

        expect(result.outcome).toBe("committed");
        expect(confirms).toEqual([]);
        expect(files.get("README.md")).toBe("# Backups\n");
        expect(files.get(`${BASE}/${APP_PATH}/Pages/Home/Content.xaml`)).toBe("<Home />");
        expect(files.get(`${BASE}/${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`)).toBe("{% raw %}hello{% endraw %}");
        expect(JSON.parse(files.get(`${BASE}/.magnus-backup.json`)!)).toEqual({
            version: 1,
            server: SERVER,
            files: {
                [`${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`]: { contentUrl: url("block"), ...fingerprints("{% raw %}hello{% endraw %}") },
                [`${APP_PATH}/Pages/Home/Content.xaml`]: { contentUrl: url("home"), ...fingerprints("<Home />") }
            }
        });

        const head = fake.head();

        expect(head.author).toEqual(MAGNUS_IDENTITY);
        expect(head.committer).toEqual(MAGNUS_IDENTITY);
        expect(head.message.split("\n")[0]).toBe("Magnus initial backup: App - Jays Junkyard (example.org), 2 files");
        expect(result.outcome === "committed" && result.commits.map(c => [c.kind, c.added])).toEqual([["catch-up", 2]]);
    });

    it("makes no commit when nothing changed", async () => {
        await runBackup(backup().input);

        const before = fake.refs.get("main");

        fake.log = [];

        const result = await runBackup(backup().input);

        expect(result.outcome).toBe("up-to-date");
        expect(fake.refs.get("main")).toBe(before);
        expect(mutations()).toEqual([]);
    });

    it("updates a file that changed on the server", async () => {
        await runBackup(backup().input);
        serverItems.get(url("home"))!.text = "<Home v2 />";

        const result = await runBackup(backup().input);

        expect(result.outcome === "committed" && result.commits.map(c => [c.kind, c.changed])).toEqual([["catch-up", 1]]);
        expect(fake.files().get(`${BASE}/${APP_PATH}/Pages/Home/Content.xaml`)).toBe("<Home v2 />");
        expect(fake.head().message.split("\n")[0]).toBe("Magnus catch-up: App - Jays Junkyard (example.org), 1 changed");
    });

    it("removes a file gone from the server only when the manifest lists it and it is in scope", async () => {
        // Another app, backed up earlier, sits outside this run's scope.
        serverItems.set(`${SERVER}/other`, { segments: ["Mobile Apps", "Other App", "Home"], fileName: "c.xaml", text: "<Other />" });
        await runBackup(backup({ scopeRoots: [APP_ROOT, ["Mobile Apps", "Other App"]] }).input);
        fake.commitOnTop("main", { [`${BASE}/${APP_PATH}/Notes.md`]: "written by hand" });

        serverItems.delete(`${SERVER}/other`);
        serverItems.delete(url("block"));

        const { input, confirms } = backup();
        const result = await runBackup(input);
        const files = fake.files();

        expect(result.outcome).toBe("committed");
        expect(confirms).toEqual([
            "Remove 1 file in triumph/backups on branch main, under folder rock. The file to remove was written by an earlier backup and is no longer on the server."
        ]);
        expect(files.has(`${BASE}/${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`)).toBe(false);
        expect(files.get(`${BASE}/Mobile Apps/Other App/Home.xaml`)).toBe("<Other />");
        expect(files.get(`${BASE}/${APP_PATH}/Notes.md`)).toBe("written by hand");

        const manifest = JSON.parse(files.get(`${BASE}/.magnus-backup.json`)!);

        expect(Object.keys(manifest.files)).toEqual(["Mobile Apps/Other App/Home.xaml", `${APP_PATH}/Pages/Home/Content.xaml`]);
    });

    it("leaves a hand-written file alone and reports the conflict", async () => {
        fake.commitOnTop("main", { [`${BASE}/${APP_PATH}/Pages/Home/Content.xaml`]: "<Mine />" });

        const { input, confirms } = backup();
        const result = await runBackup(input);

        expect(result.outcome).toBe("committed");
        expect(result.outcome === "committed" && result.conflicts.map(c => c.path)).toEqual([`${APP_PATH}/Pages/Home/Content.xaml`]);
        expect(confirms[0]).toContain("1 file already in the folder was not written by Magnus and differs from the server, so it will be left alone");
        expect(fake.files().get(`${BASE}/${APP_PATH}/Pages/Home/Content.xaml`)).toBe("<Mine />");

        const manifest = JSON.parse(fake.files().get(`${BASE}/.magnus-backup.json`)!);

        expect(Object.keys(manifest.files)).toEqual([`${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`]);
    });

    it("writes nothing when the person declines", async () => {
        fake.commitOnTop("main", { [`${BASE}/${APP_PATH}/Pages/Home/Content.xaml`]: "<Mine />" });

        const before = fake.refs.get("main");
        const result = await runBackup(backup({ confirm: async () => false }).input);

        expect(result.outcome).toBe("declined");
        expect(fake.refs.get("main")).toBe(before);
        expect(mutations()).toEqual([]);
    });

    it("asks first when the caller requires it", async () => {
        const { input, confirms } = backup({ requireConfirmation: true });

        await runBackup(input);
        expect(confirms).toEqual(["Add 2 files in triumph/backups on branch main, under folder rock."]);
    });

    it("commits the developer's pushes first, then the catch-up, with the right people", async () => {
        await runBackup(backup().input);
        serverItems.get(url("home"))!.text = "<Home mine />";
        serverItems.get(url("block"))!.text = "teammate edit";
        item("new", ["Pages", "New", "Content"], "<New />", "content.xaml");

        const pushed = journalFor("home", "<Home mine />", "Fix the header spacing");
        const result = await runBackup(backup({
            journal: [journalFor("block", "something older"), pushed],
            units: { singular: "page", plural: "pages", keyOf: p => (p.includes("/Pages/") ? p.split("/").slice(0, 5).join("/") : null) }
        }).input);

        expect(result.outcome).toBe("committed");
        if (result.outcome !== "committed") {
            return;
        }

        expect(result.consumed).toEqual([pushed]);
        expect(result.commits.map(c => [c.kind, c.added, c.changed])).toEqual([["developer", 0, 1], ["catch-up", 1, 1]]);

        const catchUp = fake.head();
        const developer = fake.commits.get(catchUp.parents[0])!;

        expect(developer.author).toEqual(MAGNUS_IDENTITY);
        expect(developer.committer).toEqual(MAGNUS_IDENTITY);
        expect(developer.message).toBe([
            "Magnus push: Fix the header spacing (example.org)",
            "",
            `${APP_PATH}/Pages/Home`,
            "- changed: Content.xaml (Fix the header spacing)",
            "",
            `Co-authored-by: ${DEVELOPER.name} <${DEVELOPER.email}>`,
            ""
        ].join("\n"));
        expect(catchUp.author).toEqual(MAGNUS_IDENTITY);
        expect(catchUp.committer).toEqual(MAGNUS_IDENTITY);
        expect(catchUp.message.split("\n")[0]).toBe("Magnus catch-up: App - Jays Junkyard (example.org), 1 changed, 1 added");

        // The developer commit holds only the developer's change, and a
        // manifest that matches its own tree.
        const devFiles = fake.flatten(developer.tree);
        const devManifest = JSON.parse(fake.blobs.get(devFiles.get(`${BASE}/.magnus-backup.json`)!)!.toString("utf8"));

        expect(fake.blobs.get(devFiles.get(`${BASE}/${APP_PATH}/Pages/Home/Content.xaml`)!)!.toString()).toBe("<Home mine />");
        expect(fake.blobs.get(devFiles.get(`${BASE}/${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`)!)!.toString()).toBe("{% raw %}hello{% endraw %}");
        expect(Object.keys(devManifest.files)).toHaveLength(2);

        const finalManifest = JSON.parse(fake.files().get(`${BASE}/.magnus-backup.json`)!);

        expect(Object.keys(finalManifest.files)).toHaveLength(3);
        expect(fake.files().get(`${BASE}/${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`)).toBe("teammate edit");
    });

    it("makes a single developer commit carrying the final manifest when nothing else changed", async () => {
        await runBackup(backup().input);
        serverItems.get(url("home"))!.text = "<Home mine />";

        const result = await runBackup(backup({ journal: [journalFor("home", "<Home mine />")] }).input);

        expect(result.outcome === "committed" && result.commits.map(c => c.kind)).toEqual(["developer"]);
        expect(fake.head().author).toEqual(MAGNUS_IDENTITY);
        expect(fake.head().message).toContain(`Co-authored-by: ${DEVELOPER.name} <${DEVELOPER.email}>`);
    });

    it("plans again and retries when the branch moves meanwhile", async () => {
        fake.beforeRefUpdate = () => {
 fake.commitOnTop("main", { "other/notes.md": "teammate" }); 
};

        const progress: string[] = [];
        const result = await runBackup(backup({ progress: e => progress.push(e.step) }).input);
        const files = fake.files();

        expect(result.outcome).toBe("committed");
        expect(progress).toContain("retrying");
        expect(files.get("other/notes.md")).toBe("teammate");
        expect(files.get(`${BASE}/${APP_PATH}/Pages/Home/Content.xaml`)).toBe("<Home />");
        expect(fake.log.filter(l => l.method === "PATCH")).toHaveLength(2);
    });

    it("gives up after three retries if the branch keeps moving", async () => {
        let moves = 0;
        const github = client();
        const update = github.updateBranch.bind(github);

        github.updateBranch = async (...args) => {
            moves++;
            fake.commitOnTop("main", { [`other/${moves}.md`]: "x" });
            return update(...args);
        };

        const error = await caught(runBackup(backup({ github }).input));

        expect(error.kind).toBe("not-fast-forward");
        expect(moves).toBe(4);
    });

    it("surfaces a protected branch as a plain error", async () => {
        fake.protectedBranches.add("main");

        const error = await caught(runBackup(backup().input));

        expect(error.kind).toBe("forbidden");
        expect(error.message).toBe("GitHub refused the change. Check that you can push to this repository and that the branch accepts direct commits. GitHub said: Protected branch update failed for refs/heads/main.");
        expect(error.message).not.toContain(TOKEN);
    });

    it("still sees every file when GitHub truncates the folder listing", async () => {
        for (let i = 0; i < 20; i++) {
            item(`p${i}`, ["Pages", `Page ${i}`, "Content"], `<P${i} />`, "content.xaml");
        }
        await runBackup(backup().input);
        fake.truncateOver = 10;
        fake.log = [];

        const result = await runBackup(backup().input);

        expect(result.outcome).toBe("up-to-date");
        expect(fake.log.some(l => l.path.includes("/git/trees/") && !l.path.includes("recursive"))).toBe(true);
    });

    it("chunks a large first backup across several tree calls", async () => {
        for (let i = 0; i < 12; i++) {
            item(`p${i}`, ["Pages", `Page ${i}`, "Content"], `<P${i} />`, "content.xaml");
        }

        const result = await runBackup(backup({}, { treeChunkEntries: 5 }).input);

        expect(result.outcome).toBe("committed");
        // 14 files plus the manifest: 5 + 5 + 5.
        expect(fake.log.filter(l => l.path.endsWith("/git/trees")).map(l => (l.body as { tree: unknown[] }).tree.length)).toEqual([5, 5, 5]);
        expect([...fake.files().keys()].filter(p => p.startsWith(`${BASE}/`))).toHaveLength(15);
    });

    it("refuses a folder that backs up another server", async () => {
        fake.commitOnTop("main", { [`${BASE}/.magnus-backup.json`]: serializeBackupManifest({ version: 1, server: "https://other.example.org", files: {} }) });

        const result = await runBackup(backup().input);

        expect(result).toEqual({ outcome: "other-server", server: "https://other.example.org" });
        expect(mutations()).toEqual([]);
    });

    it("disambiguates two items with the same display path and reports them", async () => {
        item("twin", ["Pages", "Home", "Content"], "<Twin />", "content.xaml");

        const result = await runBackup(backup().input);

        expect(result.outcome === "committed" && result.disambiguated.map(d => d.wanted)).toEqual([
            `${APP_PATH}/Pages/Home/Content.xaml`,
            `${APP_PATH}/Pages/Home/Content.xaml`
        ]);
        expect([...fake.files().keys()].filter(p => p.includes("/Pages/Home/"))).toHaveLength(2);
    });
});

// #endregion

describe("runBackup with fingerprints", () => {
    const HOME_PATH = `${BASE}/${APP_PATH}/Pages/Home/Content.xaml`;
    const BLOCK_PATH = `${BASE}/${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`;
    const hashed = (options: { hashOf?: Record<string, string | null> } = {}): IRunBackupInput => backup({ files: sources({ hashes: true, ...options }) }).input;

    beforeEach(async () => {
        reads = [];
        serverItems = new Map();
        item("home", ["Pages", "Home", "Content"], "<Home />", "content.xaml");
        item("block", ["Blocks", "[Main] Content - Content", "Content"], "{% raw %}hello{% endraw %}");
        fake.seed("main", { "README.md": "# Backups\n" });
        await runBackup(hashed());
        reads = [];
        fake.log = [];
    });

    it("reads nothing and commits nothing when the app is unchanged", async () => {
        const before = fake.refs.get("main");
        const result = await runBackup(hashed());

        expect(result.outcome).toBe("up-to-date");
        expect(reads).toEqual([]);
        expect(result.outcome !== "other-server" && [result.filesRead, result.filesSkipped]).toEqual([0, 2]);
        expect(fake.refs.get("main")).toBe(before);
        expect(mutations()).toEqual([]);
    });

    it("reads exactly the file whose hash changed, and backs it up", async () => {
        serverItems.get(url("home"))!.text = "<Home v2 />";

        const result = await runBackup(hashed());

        expect(reads).toEqual([url("home")]);
        expect(result.outcome === "committed" && [result.filesRead, result.filesSkipped, result.commits.map(c => c.changed)]).toEqual([1, 1, [1]]);
        expect(fake.files().get(HOME_PATH)).toBe("<Home v2 />");

        const manifest = JSON.parse(fake.files().get(`${BASE}/.magnus-backup.json`)!);

        expect(manifest.files[`${APP_PATH}/Pages/Home/Content.xaml`]).toEqual({ contentUrl: url("home"), ...fingerprints("<Home v2 />") });
        expect(manifest.files[`${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`]).toEqual({ contentUrl: url("block"), ...fingerprints("{% raw %}hello{% endraw %}") });
    });

    it("reads a file the server gave no hash for", async () => {
        const result = await runBackup(hashed({ hashOf: { block: null } }));

        expect(reads).toEqual([url("block")]);
        expect(result.outcome).toBe("up-to-date");
    });

    it("reads everything once from a manifest without fingerprints, then writes them", async () => {
        const manifestPath = `${BASE}/.magnus-backup.json`;
        const old = {
            version: 1,
            server: SERVER,
            files: {
                [`${APP_PATH}/Blocks/[Main] Content - Content/Content.lava`]: { contentUrl: url("block") },
                [`${APP_PATH}/Pages/Home/Content.xaml`]: { contentUrl: url("home") }
            }
        };

        fake.commitOnTop("main", { [manifestPath]: `${JSON.stringify(old, null, 2)}\n` });
        fake.log = [];

        const first = await runBackup(hashed());

        expect(reads.sort()).toEqual([url("block"), url("home")]);
        expect(first.outcome === "committed" && first.commits.map(c => [c.added, c.changed, c.removed])).toEqual([[0, 0, 0]]);
        expect(JSON.parse(fake.files().get(manifestPath)!).files[`${APP_PATH}/Pages/Home/Content.xaml`]).toEqual({ contentUrl: url("home"), ...fingerprints("<Home />") });

        reads = [];

        const second = await runBackup(hashed());

        expect(second.outcome).toBe("up-to-date");
        expect(reads).toEqual([]);
    });

    it("notices a backed up file edited by hand in the repository and restores it from the server", async () => {
        fake.commitOnTop("main", { [BLOCK_PATH]: "edited on GitHub" });

        const { input, confirms } = backup({ files: sources({ hashes: true }) });
        const result = await runBackup(input);

        expect(reads).toEqual([url("block")]);
        expect(confirms).toEqual([]);
        expect(result.outcome === "committed" && result.commits.map(c => [c.kind, c.changed])).toEqual([["catch-up", 1]]);
        expect(fake.files().get(BLOCK_PATH)).toBe("{% raw %}hello{% endraw %}");
    });

    it("trusts the bytes read when they do not match the listed hash", async () => {
        const staleHash = sha256Hex(Buffer.from("<Home />", "utf8"));

        serverItems.get(url("home"))!.text = "<Home v3 />";
        fake.commitOnTop("main", { [HOME_PATH]: "edited on GitHub" });

        const result = await runBackup(hashed({ hashOf: { home: staleHash, block: "f".repeat(64) } }));

        expect(result.outcome !== "other-server" && result.hashMismatches).toBe(2);
        expect(fake.files().get(HOME_PATH)).toBe("<Home v3 />");
        expect(JSON.parse(fake.files().get(`${BASE}/.magnus-backup.json`)!).files[`${APP_PATH}/Pages/Home/Content.xaml`].sha256).toBe(fingerprints("<Home v3 />").sha256);
    });

    it("reads a file it skipped when the branch moves and someone edited it meanwhile", async () => {
        serverItems.get(url("home"))!.text = "<Home v2 />";
        fake.beforeRefUpdate = () => {
            fake.commitOnTop("main", { [BLOCK_PATH]: "edited on GitHub" });
        };

        const result = await runBackup(hashed());

        expect(reads.sort()).toEqual([url("block"), url("home")]);
        expect(result.outcome === "committed" && result.filesRead).toBe(2);
        expect(fake.files().get(BLOCK_PATH)).toBe("{% raw %}hello{% endraw %}");
        expect(fake.files().get(HOME_PATH)).toBe("<Home v2 />");
    });

    it("never removes a file when the bulk listing was incomplete, because the walk lists it", async () => {
        const app = "/api/TriumphTech/Magnus/GetTreeItems/mobileapps/app/1";
        const home: BackupDescriptor = { displayName: "Content", uri: "/api/TriumphTech/Magnus/mobileapps/1/home", isFolder: false, parentUri: `${app}/home`, hash: sha256Hex(Buffer.from("<Home />", "utf8")) };
        const tree: BackupDescriptor[] = [
            { displayName: "Pages", uri: `${app}/pages`, isFolder: true, parentUri: null },
            { displayName: "Home", uri: `${app}/home`, isFolder: true, parentUri: `${app}/pages` },
            home,
            { displayName: "Blocks", uri: `${app}/blocks`, isFolder: true, parentUri: null },
            { displayName: "[Main] Content - Content", uri: `${app}/block`, isFolder: true, parentUri: `${app}/blocks` },
            { displayName: "Content", uri: "/api/TriumphTech/Magnus/mobileapps/1/block", isFolder: false, parentUri: `${app}/block` }
        ];
        const fetchChildren: FetchChildren = async uri => tree
            .filter(i => (uri === app ? i.parentUri === null : i.parentUri === uri))
            .map(({ parentUri: _p, hash: _h, ...rest }) => rest);
        // The server stopped early and left the block out.
        const listed = await listRootFiles(async () => ({ items: tree.slice(0, 3), complete: false }), fetchChildren, SERVER, APP_ROOT, app);

        expect(listed.via).toBe("walk");
        expect(listed.entries).toHaveLength(2);
        expect(listed.entries.every(e => e.sha256 === undefined)).toBe(true);

        // These test addresses carry no extension, so take the file names the other tests use.
        const entries = listed.entries.map(e => ({ ...e, fileName: serverItems.get(e.contentUrl)!.fileName }));
        const files = queuedReads(entries, async contentUrl => {
            reads.push(contentUrl);
            return new Uint8Array(Buffer.from(serverItems.get(contentUrl)!.text, "utf8"));
        });
        const result = await runBackup(backup({ files }).input);

        expect(result.outcome).toBe("up-to-date");
        expect(result.outcome !== "other-server" && result.plan.remove).toEqual([]);
        expect(reads.sort()).toEqual([url("block"), url("home")]);
        expect(fake.files().has(BLOCK_PATH)).toBe(true);
    });

    it("uses a complete bulk listing, with its hashes", async () => {
        const listed = await listRootFiles(async () => ({ items: [{ displayName: "F", uri: "/api/TriumphTech/Magnus/x/f.txt", isFolder: false, hash: "a".repeat(64) }], complete: true }), async () => {
            throw new Error("the walk should not run");
        }, SERVER, ["X"], "/root");

        expect(listed.via).toBe("bulk");
        expect(listed.entries.map(e => e.sha256)).toEqual(["a".repeat(64)]);
    });
});
