import { describe, expect, it } from "vitest";
import { normalizeFlatTreeResponse } from "../flatTree";

/**
 * `normalizeFlatTreeResponse` decides how much to trust a flat-tree response,
 * across three plugin generations. Getting the "unknown completeness" case wrong
 * in the optimistic direction deletes files the server still has, which is why
 * every branch is pinned.
 */
describe("normalizeFlatTreeResponse", () => {
    const item = (uri: string): IFlatTreeItem => ({
        uri,
        displayName: uri,
        isFolder: false
    } as IFlatTreeItem);

    it("reads a complete 2.4.0 envelope", () => {
        const result = normalizeFlatTreeResponse({
            items: [item("a"), item("b")],
            complete: true,
            incompleteReason: null
        });
        expect(result).not.toBeNull();
        expect(result!.items).toHaveLength(2);
        expect(result!.complete).toBe(true);
        expect(result!.incompleteReason).toBeNull();
    });

    it("reads an incomplete envelope and keeps the reason", () => {
        // The reason is for the message shown to the user, never for control
        // flow: callers branch on `complete` alone.
        const result = normalizeFlatTreeResponse({
            items: [item("a")],
            complete: false,
            incompleteReason: "item-cap"
        });
        expect(result!.complete).toBe(false);
        expect(result!.incompleteReason).toBe("item-cap");
        expect(result!.items).toHaveLength(1);
    });

    it("treats an envelope with an empty item list as valid, not as unsupported", () => {
        // A genuinely emptied resource reports zero items with complete: true.
        // Collapsing that into null would send the caller down the recursive
        // walk and lose the completeness signal it just received.
        const result = normalizeFlatTreeResponse({ items: [], complete: true });
        expect(result).not.toBeNull();
        expect(result!.items).toHaveLength(0);
        expect(result!.complete).toBe(true);
    });

    it("treats a bare array from an older plugin as incomplete", () => {
        // Plugin 2.3.x has no way to say whether the list is whole. Unknown must
        // read as incomplete: assuming complete deletes files that still exist,
        // while assuming incomplete only withholds deletions until upgrade.
        const result = normalizeFlatTreeResponse([item("a"), item("b")]);
        expect(result!.items).toHaveLength(2);
        expect(result!.complete).toBe(false);
        expect(result!.incompleteReason).toBe("no-completeness-signal");
    });

    it("treats an envelope with no completeness field as incomplete", () => {
        // Defensive: a partial upgrade, or a proxy stripping fields, must not
        // read as complete just because the items arrived.
        const result = normalizeFlatTreeResponse({ items: [item("a")] });
        expect(result!.complete).toBe(false);
        expect(result!.incompleteReason).toBe("no-completeness-signal");
    });

    it("treats a non-boolean completeness field as no signal", () => {
        // `complete: "true"` is not a signal, it is a bug somewhere upstream.
        const result = normalizeFlatTreeResponse({ items: [], complete: "true" });
        expect(result!.complete).toBe(false);
        expect(result!.incompleteReason).toBe("no-completeness-signal");
    });

    it("returns null for bodies that are neither shape", () => {
        // A 200 carrying an HTML error page or a Rock catch-all body means the
        // endpoint isn't really implemented. Callers read null as "fall back to
        // the recursive walk", which is the safe path.
        expect(normalizeFlatTreeResponse("<html>Not Found</html>")).toBeNull();
        expect(normalizeFlatTreeResponse(null)).toBeNull();
        expect(normalizeFlatTreeResponse(undefined)).toBeNull();
        expect(normalizeFlatTreeResponse({ message: "no route" })).toBeNull();
        expect(normalizeFlatTreeResponse({ items: "not an array" })).toBeNull();
    });
});
