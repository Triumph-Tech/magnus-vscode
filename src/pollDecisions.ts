/**
 * Decisions for noticing changes on the server without listing it.
 *
 * `GetTreeStamp` returns one cheap aggregate token per subtree. Backup to
 * GitHub compares it against the last one it saw and lists the item again
 * only when it moved.
 *
 * Everything here is pure. The comparison has an asymmetric failure cost: a
 * false "unchanged" means a change on the server goes unnoticed, so anything
 * ambiguous resolves to "changed".
 */

/**
 * A server-side stamp: an aggregate change token for one subtree.
 *
 * Compared only against the previous stamp for the same root, never against the
 * client's own item count. The server cannot filter these by the caller's
 * permissions without loading and authorising every row, which is the
 * enumeration the stamp exists to avoid, so the counts here are unfiltered and
 * only meaningful relative to themselves.
 */
export interface IStampObservation {
    /** Most recent modification time under the subtree, ISO 8601, or null. */
    stamp: string | null;
    /** Number of items under the subtree, unfiltered. */
    itemCount: number;
}

/**
 * Outcome of comparing a fresh stamp against the last one seen.
 *
 *   - `first-observation`: nothing to compare against yet.
 *   - `changed`: something under this root moved; look closer.
 *   - `unchanged`: steady state, which is the common case; stop here.
 */
export type StampVerdict = "first-observation" | "changed" | "unchanged";

/**
 * Decide whether a root needs a closer look.
 *
 * `first-observation` is reported separately from `changed` so the caller can
 * choose: on the very first check there is genuinely no prior state, and
 * treating that as a change would mean every start triggers a full sweep
 * whether or not anything happened.
 *
 * The count is compared as well as the timestamp because deleting an item does
 * not move a maximum modification time. A timestamp alone misses deletions
 * entirely, which is the change most worth noticing.
 */
export function classifyStampChange(
    previous: IStampObservation | null | undefined,
    current: IStampObservation
): StampVerdict {
    if (!previous) {
        return "first-observation";
    }

    if (previous.itemCount !== current.itemCount) {
        return "changed";
    }

    // Compared as strings deliberately. These are opaque tokens echoed back from
    // the server, and parsing them into dates would introduce timezone and
    // precision questions that cannot change the answer: any difference at all
    // means something moved.
    return previous.stamp === current.stamp ? "unchanged" : "changed";
}
