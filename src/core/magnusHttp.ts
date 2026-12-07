/**
 * The few server calls the CLI makes, on Node's own HTTP modules.
 *
 * The CLI never signs in. It uses the session the extension shares with it, so
 * a missing or expired session is reported as something to fix in VS Code.
 */

import * as http from "http";
import * as https from "https";
import { normalizeServer } from "./itemUris";
import { TreeItem } from "./treePath";

const ROOT_TREE_PATH = "/api/TriumphTech/Magnus/GetTreeItems/root";

export class SessionError extends Error {
    public constructor(serverUrl: string) {
        super(`Not signed in to ${serverUrl}. Open VS Code and expand this server in the Magnus sidebar, then try again.`);
        this.name = "SessionError";
    }
}

export class ServerError extends Error {
    public readonly status: number;

    public constructor(status: number, url: string) {
        super(status === 404
            ? `The server has nothing at ${url}.`
            : status === 403
                ? "The server denied access to this item."
                : `The server answered ${status}.`);
        this.name = "ServerError";
        this.status = status;
    }
}

type RawResponse = { status: number; body: Buffer };

function request(method: string, url: string, cookie: string, body?: Uint8Array): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const transport = target.protocol === "http:" ? http : https;
        const headers: Record<string, string | number> = { "Cookie": cookie };

        if (body) {
            headers["Content-Type"] = "application/octet-stream";
            headers["Content-Length"] = body.byteLength;
        }

        const req = transport.request(target, { method, headers, timeout: 60000 }, res => {
            const chunks: Buffer[] = [];

            res.on("data", chunk => chunks.push(chunk as Buffer));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
            res.on("error", reject);
        });

        req.on("timeout", () => req.destroy(new Error(`Timed out waiting for ${target.host}.`)));
        req.on("error", reject);
        req.end(body ? Buffer.from(body) : undefined);
    });
}

/** Rock answers in PascalCase; the client works in camelCase. */
function camelCaseKeys(_key: string, value: unknown): unknown {
    if (value && typeof value === "object" && !Array.isArray(value)) {
        const object = value as Record<string, unknown>;

        for (const key of Object.keys(object)) {
            if (/^[A-Z]/.test(key)) {
                object[key.charAt(0).toLowerCase() + key.substring(1)] = object[key];
                delete object[key];
            }
        }
    }

    return value;
}

export class MagnusHttp {
    private readonly serverUrl: string;
    private readonly cookie: string;

    public constructor(serverUrl: string, cookie: string) {
        this.serverUrl = normalizeServer(serverUrl);
        this.cookie = cookie;
    }

    private absolute(uri: string): string {
        if (uri.includes("://")) {
            return uri;
        }

        return `${this.serverUrl}${uri.startsWith("/") ? "" : "/"}${uri}`;
    }

    private async send(method: string, url: string, body?: Uint8Array): Promise<Buffer> {
        // The session cookie only ever goes to the server it belongs to.
        if (!url.toLowerCase().startsWith(`${this.serverUrl}/`)) {
            throw new Error(`Refusing to contact ${url}: it is not on ${this.serverUrl}.`);
        }

        const response = await request(method, url, this.cookie, body);

        if (response.status === 401) {
            throw new SessionError(this.serverUrl);
        }
        if (response.status < 200 || response.status >= 300) {
            throw new ServerError(response.status, url);
        }

        return response.body;
    }

    /** The children of a tree item, or of the root when `parentUri` is null. */
    public async listChildren(parentUri: string | null): Promise<TreeItem[]> {
        const body = await this.send("GET", this.absolute(parentUri && parentUri !== "" ? parentUri : ROOT_TREE_PATH));
        const items = JSON.parse(body.toString("utf8"), camelCaseKeys);

        return Array.isArray(items) ? items as TreeItem[] : [];
    }

    public async readContent(contentUrl: string): Promise<Uint8Array> {
        return new Uint8Array(await this.send("GET", contentUrl));
    }

    public async writeContent(contentUrl: string, content: Uint8Array): Promise<void> {
        await this.send("POST", contentUrl, content);
    }
}
