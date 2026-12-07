import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import {
    backupPath,
    contentKey,
    fileExtension,
    mapBackupPaths,
    normalizeBaseFolder,
    repoPath,
    safeSegment,
    scopePrefix
} from "../core/backup/backupPaths";
import { gitBlobSha, sha256Hex } from "../core/backup/gitSha";

const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));

describe("gitBlobSha", () => {
    it("matches Git for the empty blob", () => {
        expect(gitBlobSha(new Uint8Array())).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    });

    it("matches Git for hello and a newline", () => {
        expect(gitBlobSha(bytes("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    });

    it("counts bytes, not characters", () => {
        // "é" is two bytes in UTF-8; the header must say 2.
        const expected = createHash("sha1").update(Buffer.concat([Buffer.from("blob 2\0"), Buffer.from("é", "utf8")])).digest("hex");

        expect(gitBlobSha(bytes("é"))).toBe(expected);
    });

    it("gives the same sha256 as the push journal's fingerprint", () => {
        expect(sha256Hex(bytes("hello\n"))).toBe("5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03");
    });
});

describe("backupPath", () => {
    it("follows the display names and adds the real extension", () => {
        expect(backupPath(
            ["Mobile Apps", "Sandbox - Jay", "App - Jays Junkyard", "Blocks", "[Main] Content - Content", "Content"],
            "content.lava"
        )).toBe("Mobile Apps/Sandbox - Jay/App - Jays Junkyard/Blocks/[Main] Content - Content/Content.lava");
    });

    it("does not add an extension the display name already ends with, in any case", () => {
        expect(backupPath(["Themes", "Main.CSS"], "main.css")).toBe("Themes/Main.CSS");
        expect(backupPath(["Home.xaml"], "content.xaml")).toBe("Home.xaml");
    });

    it("keeps a name with no usable extension as it is", () => {
        expect(backupPath(["Skills", "Readme"], "README")).toBe("Skills/Readme");
        expect(backupPath(["Odd"], "file.has spaces")).toBe("Odd");
    });

    it("trims trailing dots before the extension", () => {
        expect(backupPath(["A", "Content."], "c.lava")).toBe("A/Content.lava");
    });
});

describe("safeSegment", () => {
    it("replaces each unsafe character run with one hyphen", () => {
        expect(safeSegment("a:b")).toBe("a-b");
        expect(safeSegment("What?*")).toBe("What-");
        expect(safeSegment("x<>|\"y")).toBe("x-y");
        expect(safeSegment("tab\there\u0000nul\u007fdel")).toBe("tab-here-nul-del");
    });

    it("never makes a doubled hyphen", () => {
        expect(safeSegment("Sandbox / Jay")).toBe("Sandbox - Jay");
        expect(safeSegment("a-/b")).toBe("a-b");
        expect(safeSegment("a/-b")).toBe("a-b");
        expect(safeSegment("a/b\\c")).toBe("a-b-c");
    });

    it("trims trailing dots and spaces", () => {
        expect(safeSegment("Name. . ")).toBe("Name");
    });

    it("never gives an empty, dot or dot-dot segment", () => {
        expect(safeSegment("")).toBe("_");
        expect(safeSegment(".")).toBe("_");
        expect(safeSegment("..")).toBe("_");
        expect(safeSegment("   ")).toBe("_");
    });

    it("never gives a .git segment", () => {
        expect(safeSegment(".git")).toBe("_.git");
        expect(safeSegment(".GIT")).toBe("_.GIT");
        expect(safeSegment(".git.")).toBe("_.git");
    });

    it("moves Windows device names out of the way", () => {
        expect(safeSegment("CON")).toBe("CON_");
        expect(safeSegment("nul", ".lava")).toBe("nul_.lava");
        expect(safeSegment("Console")).toBe("Console");
    });

    it("caps a segment at 200 bytes and keeps the extension", () => {
        const segment = safeSegment("é".repeat(300), ".lava");

        expect(Buffer.byteLength(segment, "utf8")).toBeLessThanOrEqual(200);
        expect(segment.endsWith(".lava")).toBe(true);
    });
});

describe("fileExtension", () => {
    it("takes the last extension only when it is simple", () => {
        expect(fileExtension("content.lava")).toBe(".lava");
        expect(fileExtension("a.b.xaml")).toBe(".xaml");
        expect(fileExtension(".hidden")).toBe("");
        expect(fileExtension("trailing.")).toBe("");
        expect(fileExtension("bad.ex/t")).toBe("");
    });
});

describe("normalizeBaseFolder", () => {
    it("drops leading, trailing and doubled slashes", () => {
        expect(normalizeBaseFolder("/backups//rock/")).toBe("backups/rock");
        expect(normalizeBaseFolder("\\backups\\rock")).toBe("backups/rock");
        expect(normalizeBaseFolder("./a/./b")).toBe("a/b");
        expect(normalizeBaseFolder("")).toBe("");
        expect(normalizeBaseFolder("/")).toBe("");
    });

    it("refuses .. and .git", () => {
        expect(() => normalizeBaseFolder("a/../b")).toThrow(/\.\./);
        expect(() => normalizeBaseFolder(".git/x")).toThrow(/\.git/);
    });

    it("makes each level safe", () => {
        expect(normalizeBaseFolder("a:b/c")).toBe("a-b/c");
    });
});

describe("repoPath, scopePrefix and contentKey", () => {
    it("joins under the base folder or at the top", () => {
        expect(repoPath("x/y", "a.lava")).toBe("x/y/a.lava");
        expect(repoPath("", "a.lava")).toBe("a.lava");
    });

    it("maps a scope root the same way as folders", () => {
        expect(scopePrefix(["Mobile Apps", "Sandbox / Jay"])).toBe("Mobile Apps/Sandbox - Jay");
    });

    it("drops scheme and host but keeps letter case", () => {
        expect(contentKey("https://Rock.Example.org/api/X/AbC")).toBe("/api/X/AbC");
        expect(contentKey("http://rock.example.org/api/X/AbC")).toBe("/api/X/AbC");
    });
});

describe("mapBackupPaths", () => {
    const item = (contentUrl: string, ...segments: string[]): { displaySegments: string[]; fileName: string; contentUrl: string } =>
        ({ displaySegments: segments, fileName: "content.lava", contentUrl });

    it("keeps natural paths when nothing collides", () => {
        const map = mapBackupPaths([item("https://r/1", "App", "A"), item("https://r/2", "App", "B")]);

        expect(map.paths.get("https://r/1")).toBe("App/A.lava");
        expect(map.paths.get("https://r/2")).toBe("App/B.lava");
        expect(map.disambiguated).toEqual([]);
    });

    it("suffixes every colliding item with a stable id from its content URL", () => {
        const first = mapBackupPaths([item("https://r/1", "App", "Content"), item("https://r/2", "App", "Content")]);
        const reversed = mapBackupPaths([item("https://r/2", "App", "Content"), item("https://r/1", "App", "Content")]);
        const id = (url: string): string => createHash("sha1").update(contentKey(url)).digest("hex").substring(0, 6);

        expect(first.paths.get("https://r/1")).toBe(`App/Content (${id("https://r/1")}).lava`);
        expect(first.paths.get("https://r/2")).toBe(`App/Content (${id("https://r/2")}).lava`);
        expect(reversed.paths).toEqual(first.paths);
        expect(first.disambiguated.map(d => d.wanted)).toEqual(["App/Content.lava", "App/Content.lava"]);
    });

    it("uses the same id for http and https spellings of the server", () => {
        const a = mapBackupPaths([item("https://r/1", "C"), item("https://r/2", "C")]);
        const b = mapBackupPaths([item("http://r/1", "C"), item("http://r/2", "C")]);

        expect(a.paths.get("https://r/1")).toBe(b.paths.get("http://r/1"));
    });

    it("treats paths differing only in letter case as colliding", () => {
        const map = mapBackupPaths([item("https://r/1", "Home"), item("https://r/2", "home")]);

        expect(map.disambiguated).toHaveLength(2);
    });

    it("lets the item the manifest already lists keep the plain path", () => {
        const map = mapBackupPaths(
            [item("https://r/1", "App", "Content"), item("https://r/2", "App", "Content")],
            new Map([["App/Content.lava", "https://r/2"]])
        );

        expect(map.paths.get("https://r/2")).toBe("App/Content.lava");
        expect(map.disambiguated.map(d => d.contentUrl)).toEqual(["https://r/1"]);
    });

    it("moves a file whose path is also another item's folder", () => {
        const map = mapBackupPaths([
            { displaySegments: ["A", "B.lava"], fileName: "x.lava", contentUrl: "https://r/1" },
            { displaySegments: ["A", "B.lava", "C"], fileName: "x.lava", contentUrl: "https://r/2" }
        ]);

        expect(map.paths.get("https://r/2")).toBe("A/B.lava/C.lava");
        expect(map.paths.get("https://r/1")).toMatch(/^A\/B \([0-9a-f]{6}\)\.lava$/);
    });

    it("never lets an item land on the manifest", () => {
        const map = mapBackupPaths([{ displaySegments: [".magnus-backup.json"], fileName: "x.json", contentUrl: "https://r/1" }]);

        expect(map.paths.get("https://r/1")).toMatch(/^\.magnus-backup \([0-9a-f]{6}\)\.json$/);
    });

    it("ignores a repeated content URL", () => {
        const map = mapBackupPaths([item("https://r/1", "A"), item("https://r/1", "B")]);

        expect(map.paths.size).toBe(1);
        expect(map.paths.get("https://r/1")).toBe("A.lava");
    });
});
