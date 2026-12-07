/**
 * The bulk listing reader. `GetFlatTree` returns a whole subtree in one
 * request, each item carrying a `parentUri` link, so a caller avoids walking
 * the tree one level at a time. Backup to GitHub uses it to list an item.
 */

/**
 * Normalise whatever the GetFlatTree endpoint returned into a single shape.
 *
 * Three cases have to be told apart, and conflating any two of them is a
 * data-loss bug rather than a cosmetic one:
 *
 *   1. Plugin 2.4.0+ returns `{ items, complete, incompleteReason }`.
 *   2. Plugin 2.3.x and earlier return a bare array, with no way to say whether
 *      it is the whole subtree.
 *   3. Anything else, including a 200 carrying an HTML error page or a Rock
 *      catch-all route body, means the endpoint is not really there.
 *
 * Case 2 is reported as `complete: false`. Unknown completeness has to be
 * treated as incomplete, because the two possible mistakes are not symmetric:
 * assuming complete deletes files the server still has, while assuming
 * incomplete only withholds deletions until the plugin is upgraded.
 *
 * Case 3 returns null, which callers read as "fall back to the recursive walk".
 */
export function normalizeFlatTreeResponse(data: unknown): IFlatTreeResult | null {
    const envelope = data as IFlatTreeResult | null;

    if (envelope && typeof envelope === "object" && Array.isArray(envelope.items)) {
        const hasSignal = typeof envelope.complete === "boolean";
        return {
            items: envelope.items,
            complete: hasSignal ? envelope.complete : false,
            incompleteReason: hasSignal
                ? envelope.incompleteReason ?? null
                : "no-completeness-signal"
        };
    }

    if (Array.isArray(data)) {
        return {
            items: data as IFlatTreeItem[],
            complete: false,
            incompleteReason: "no-completeness-signal"
        };
    }

    return null;
}
