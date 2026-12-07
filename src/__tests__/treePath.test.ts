import { describe, expect, it } from "vitest";
import { PathNotFoundError, resolveDisplayPath, splitDisplayPath, TreeItem } from "../core/treePath";

const TREE: Record<string, TreeItem[]> = {
    "root": [{ displayName: "Mobile Applications", uri: "/tree/mobile", isFolder: true }, { displayName: "Themes", uri: "/tree/themes", isFolder: true }],
    "/tree/mobile": [{ displayName: "My App", uri: "/tree/app", isFolder: true }],
    "/tree/app": [{ displayName: "Content.xaml", uri: "/file/content", isFolder: false }, { displayName: "content.xaml", uri: "/file/lower", isFolder: false }]
};
const list = async (uri: string | null): Promise<TreeItem[]> => TREE[uri ?? "root"] ?? [];

describe("splitDisplayPath", () => {
    it("ignores extra slashes and surrounding spaces", () => {
        expect(splitDisplayPath("//Mobile Applications/ My App /")).toEqual(["Mobile Applications", "My App"]);
        expect(splitDisplayPath("/")).toEqual([]);
    });
});

describe("resolveDisplayPath", () => {
    it("resolves the root to no item", async () => {
        expect(await resolveDisplayPath(list, "/")).toEqual({ item: null, displayPath: "/" });
    });

    it("walks names to a file and reports the server's spelling", async () => {
        const resolved = await resolveDisplayPath(list, "mobile applications/my app/Content.xaml");

        expect(resolved.displayPath).toBe("/Mobile Applications/My App/Content.xaml");
        expect(resolved.item?.uri).toBe("/file/content");
    });

    it("prefers an exact name over one that differs only by case", async () => {
        expect((await resolveDisplayPath(list, "/Mobile Applications/My App/content.xaml")).item?.uri).toBe("/file/lower");
    });

    it("says what is there when a name is missing", async () => {
        const failure = await resolveDisplayPath(list, "/Mobile Applications/Other App").catch(e => e);

        expect(failure).toBeInstanceOf(PathNotFoundError);
        expect(failure.message).toBe("Nothing named \"Other App\" under /Mobile Applications.");
        expect(failure.available).toEqual(["My App"]);
    });

    it("does not look inside a file", async () => {
        await expect(resolveDisplayPath(list, "/Mobile Applications/My App/Content.xaml/deeper")).rejects.toBeInstanceOf(PathNotFoundError);
    });
});
