/**
 * The folder the CLI and the extension share.
 *
 * It sits in the user's home, outside any workspace or repository, so nothing
 * in it is ever committed. The CLI writes pending changes here and the
 * extension watches the folder; neither needs the other to be running.
 *
 *   pending/<id>.json      one file per pending change
 *   sessions/<server>.json the signed-in session the extension shares with the CLI
 *   journal/<server>.jsonl what was written to the server from this computer
 *   modes.json             servers a person switched to direct mode
 *   locations/<server>.json where files sit in the Servers list, so a
 *                          pending change has a place after a reload
 *   backup.json            where each server's Backup to GitHub goes, and
 *                          each item's stamp from its last completed backup
 *   backup-check/<server>.lock
 *                          which VS Code window does the background backup
 *                          checks for a server; expires on its own
 *   bin/                   the `magnus` command
 */

import { promises as fs } from "fs";
import { homedir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { BACKUP_SETUP_FILE, IBackupServerSetup, parseBackupSetups, serializeBackupSetups } from "./backup/backupSetup";
import { normalizeServer } from "./itemUris";
import { modeFor, parsePendingRecord, PendingRecord, ServerMode } from "./pendingDecisions";
import { LocationMemory, parseLocations, serializeLocations, ServerLocations } from "./treeLocations";

export type JournalEntry = {
    at: string;
    contentUrl: string;
    displayPath: string;
    fingerprint: string;
    /** How the write reached the server. */
    via: "push" | "direct";
    note?: string;
};

export type SharedSession = {
    serverUrl: string;
    cookie: string;
    savedAt: string;
};

/** What tells two journal entries apart: entries have no id, so every field that is always written. */
function journalKey(entry: JournalEntry): string {
    return JSON.stringify([entry.at, entry.contentUrl, entry.fingerprint, entry.via, entry.displayPath]);
}

/**
 * The journal without the given entries. Each entry in `remove` takes out
 * one matching entry, so two identical lines and one consumed leaves one.
 */
export function journalWithout(entries: readonly JournalEntry[], remove: readonly JournalEntry[]): JournalEntry[] {
    const counts = new Map<string, number>();

    for (const entry of remove) {
        const key = journalKey(entry);

        counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    return entries.filter(entry => {
        const key = journalKey(entry);
        const left = counts.get(key) ?? 0;

        if (left > 0) {
            counts.set(key, left - 1);
            return false;
        }
        return true;
    });
}

/** Where the store lives. `MAGNUS_HOME` overrides it, which the tests use. */
export function storeRoot(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
    return env.MAGNUS_HOME && env.MAGNUS_HOME.trim() !== "" ? env.MAGNUS_HOME : join(home, ".magnus");
}

/** A file-name-safe key for a server. */
export function serverFileKey(serverUrl: string): string {
    return normalizeServer(serverUrl).replace(/[^a-z0-9.-]+/g, "_");
}

export class PendingStore {
    public readonly root: string;

    public constructor(root: string = storeRoot()) {
        this.root = root;
    }

    public get pendingDir(): string {
        return join(this.root, "pending");
    }

    public get binDir(): string {
        return join(this.root, "bin");
    }

    private get sessionsDir(): string {
        return join(this.root, "sessions");
    }

    private get journalDir(): string {
        return join(this.root, "journal");
    }

    private get locationsDir(): string {
        return join(this.root, "locations");
    }

    private get backupFile(): string {
        return join(this.root, BACKUP_SETUP_FILE);
    }

    private get checkLockDir(): string {
        return join(this.root, "backup-check");
    }

    private checkLockFile(serverUrl: string): string {
        return join(this.checkLockDir, `${serverFileKey(serverUrl)}.lock`);
    }

    private get modesFile(): string {
        return join(this.root, "modes.json");
    }

    /** Create the folders, private to the user. */
    public async ensure(): Promise<void> {
        for (const dir of [this.root, this.pendingDir, this.sessionsDir, this.journalDir, this.locationsDir, this.binDir]) {
            await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        }
    }

    /**
     * Write a whole file, then rename it into place. A reader watching the
     * folder sees the old file or the new one, never half of either.
     */
    private async writeAtomic(path: string, data: string): Promise<void> {
        await this.ensure();

        const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;

        await fs.writeFile(temp, data, { encoding: "utf8", mode: 0o600 });
        await fs.rename(temp, path);
    }

    // #region Pending changes

    public async savePending(record: PendingRecord): Promise<void> {
        await this.writeAtomic(join(this.pendingDir, `${record.id}.json`), JSON.stringify(record, null, 2));
    }

    public async readPending(id: string): Promise<PendingRecord | null> {
        if (!/^[a-f0-9]{16}$/.test(id)) {
            return null;
        }

        try {
            return parsePendingRecord(await fs.readFile(join(this.pendingDir, `${id}.json`), "utf8"));
        }
        catch {
            return null;
        }
    }

    /** Every readable pending change, oldest first. Unreadable files are skipped. */
    public async listPending(): Promise<PendingRecord[]> {
        let names: string[];

        try {
            names = await fs.readdir(this.pendingDir);
        }
        catch {
            return [];
        }

        const records: PendingRecord[] = [];

        for (const name of names) {
            if (!name.endsWith(".json")) {
                continue;
            }

            const record = await this.readPending(name.substring(0, name.length - 5));

            if (record) {
                records.push(record);
            }
        }

        return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    }

    public async removePending(id: string): Promise<boolean> {
        if (!/^[a-f0-9]{16}$/.test(id)) {
            return false;
        }

        try {
            await fs.unlink(join(this.pendingDir, `${id}.json`));
            return true;
        }
        catch {
            return false;
        }
    }

    // #endregion

    // #region Sessions

    public async saveSession(serverUrl: string, cookie: string, now: Date = new Date()): Promise<void> {
        const session: SharedSession = { serverUrl: normalizeServer(serverUrl), cookie, savedAt: now.toISOString() };

        await this.writeAtomic(join(this.sessionsDir, `${serverFileKey(serverUrl)}.json`), JSON.stringify(session));
    }

    public async removeSession(serverUrl: string): Promise<void> {
        try {
            await fs.unlink(join(this.sessionsDir, `${serverFileKey(serverUrl)}.json`));
        }
        catch {
            // Already gone.
        }
    }

    public async listSessions(): Promise<SharedSession[]> {
        let names: string[];

        try {
            names = await fs.readdir(this.sessionsDir);
        }
        catch {
            return [];
        }

        const sessions: SharedSession[] = [];

        for (const name of names.filter(n => n.endsWith(".json")).sort()) {
            try {
                const session = JSON.parse(await fs.readFile(join(this.sessionsDir, name), "utf8")) as SharedSession;

                if (typeof session.serverUrl === "string" && typeof session.cookie === "string") {
                    sessions.push(session);
                }
            }
            catch {
                // Skip a file that is not a session.
            }
        }

        return sessions;
    }

    // #endregion

    // #region Modes

    private async readModes(): Promise<Record<string, unknown>> {
        try {
            const value = JSON.parse(await fs.readFile(this.modesFile, "utf8"));

            return value && typeof value === "object" ? value as Record<string, unknown> : {};
        }
        catch {
            return {};
        }
    }

    public async getMode(serverUrl: string): Promise<ServerMode> {
        return modeFor(await this.readModes(), serverUrl);
    }

    public async setMode(serverUrl: string, mode: ServerMode): Promise<void> {
        const modes = await this.readModes();

        if (mode === "direct") {
            modes[normalizeServer(serverUrl)] = "direct";
        }
        else {
            delete modes[normalizeServer(serverUrl)];
        }

        await this.writeAtomic(this.modesFile, JSON.stringify(modes, null, 2));
    }

    // #endregion

    // #region Where files sit in the Servers list

    /** Every server's remembered places. A damaged file gives no places for its server. */
    public async readLocations(): Promise<LocationMemory> {
        const memory: LocationMemory = new Map();
        let names: string[];

        try {
            names = await fs.readdir(this.locationsDir);
        }
        catch {
            return memory;
        }

        for (const name of names.filter(n => n.endsWith(".json")).sort()) {
            try {
                const parsed = parseLocations(await fs.readFile(join(this.locationsDir, name), "utf8"));

                if (parsed) {
                    memory.set(parsed.serverUrl, parsed.locations);
                }
            }
            catch {
                // Skip a file that cannot be read.
            }
        }

        return memory;
    }

    public async saveLocations(serverUrl: string, locations: ServerLocations): Promise<void> {
        await this.writeAtomic(join(this.locationsDir, `${serverFileKey(serverUrl)}.json`), serializeLocations(serverUrl, locations));
    }

    // #endregion

    // #region Journal

    public async appendJournal(serverUrl: string, entry: JournalEntry): Promise<void> {
        await this.ensure();
        await fs.appendFile(
            join(this.journalDir, `${serverFileKey(serverUrl)}.jsonl`),
            `${JSON.stringify(entry)}\n`,
            { encoding: "utf8", mode: 0o600 }
        );
    }

    public async readJournal(serverUrl: string): Promise<JournalEntry[]> {
        try {
            const text = await fs.readFile(join(this.journalDir, `${serverFileKey(serverUrl)}.jsonl`), "utf8");

            return text.split("\n").filter(line => line.trim() !== "").map(line => JSON.parse(line) as JournalEntry);
        }
        catch {
            return [];
        }
    }

    /**
     * Take entries out of a server's journal, such as the ones a backup has
     * recorded. The file is rewritten whole and renamed into place. If another
     * process added a line while the new file was being written, the work is
     * redone on the newer journal, so an entry added meanwhile is kept.
     */
    public async removeJournalEntries(serverUrl: string, remove: readonly JournalEntry[]): Promise<void> {
        if (remove.length === 0) {
            return;
        }

        const path = join(this.journalDir, `${serverFileKey(serverUrl)}.jsonl`);
        const readText = async (): Promise<string> => {
            try {
                return await fs.readFile(path, "utf8");
            }
            catch {
                return "";
            }
        };

        for (let attempt = 0; attempt < 3; attempt++) {
            const before = await readText();
            const entries = before.split("\n").filter(line => line.trim() !== "").map(line => JSON.parse(line) as JournalEntry);
            const kept = journalWithout(entries, remove);

            if (kept.length === entries.length) {
                return;
            }

            const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;

            await this.ensure();
            await fs.writeFile(temp, kept.map(e => `${JSON.stringify(e)}\n`).join(""), { encoding: "utf8", mode: 0o600 });

            if (await readText() !== before) {
                await fs.unlink(temp).catch(() => undefined);
                continue;
            }

            await fs.rename(temp, path);
            return;
        }
    }

    // #endregion

    // #region Backup to GitHub

    /** Every server's backup setup. A missing or damaged file gives none. */
    public async readBackupSetups(): Promise<IBackupServerSetup[]> {
        try {
            return parseBackupSetups(await fs.readFile(this.backupFile, "utf8"));
        }
        catch {
            return [];
        }
    }

    public async saveBackupSetups(setups: readonly IBackupServerSetup[]): Promise<void> {
        await this.writeAtomic(this.backupFile, serializeBackupSetups(setups));
    }

    /** The background check lock's text for a server, or null when there is none. */
    public async readCheckLock(serverUrl: string): Promise<string | null> {
        try {
            return await fs.readFile(this.checkLockFile(serverUrl), "utf8");
        }
        catch {
            return null;
        }
    }

    /**
     * Create the lock only if no lock file exists. False when another window
     * created one first.
     */
    public async createCheckLock(serverUrl: string, text: string): Promise<boolean> {
        await fs.mkdir(this.checkLockDir, { recursive: true, mode: 0o700 });

        try {
            await fs.writeFile(this.checkLockFile(serverUrl), text, { encoding: "utf8", mode: 0o600, flag: "wx" });
            return true;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                return false;
            }
            throw error;
        }
    }

    /** Replace the lock whole. Only after deciding the old one is ours or expired. */
    public async writeCheckLock(serverUrl: string, text: string): Promise<void> {
        await fs.mkdir(this.checkLockDir, { recursive: true, mode: 0o700 });
        await this.writeAtomic(this.checkLockFile(serverUrl), text);
    }

    public async removeCheckLock(serverUrl: string): Promise<void> {
        try {
            await fs.unlink(this.checkLockFile(serverUrl));
        }
        catch {
            // Already gone.
        }
    }

    // #endregion
}
