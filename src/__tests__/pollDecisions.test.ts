import { describe, expect, it } from "vitest";
import { classifyStampChange } from "../pollDecisions";

/**
 * Whether a cheap change stamp means "go and look". A false "unchanged" leaves
 * a change on the server unnoticed, so anything ambiguous must read as changed.
 */

describe("classifyStampChange", () => {
    const obs = (stamp: string | null, itemCount: number) => ({ stamp, itemCount });

    it("reports the first tick as first-observation, not as a change", () => {
        // Nothing to compare against. Calling this "changed" would mean every
        // window reload triggered a full sweep whether or not anything happened.
        expect(classifyStampChange(null, obs("2026-08-18T10:00:00Z", 12)))
            .toBe("first-observation");
        expect(classifyStampChange(undefined, obs("2026-08-18T10:00:00Z", 12)))
            .toBe("first-observation");
    });

    it("reports an identical stamp and count as unchanged", () => {
        // The common case, and the one that has to stay cheap.
        expect(classifyStampChange(
            obs("2026-08-18T10:00:00Z", 12),
            obs("2026-08-18T10:00:00Z", 12)
        )).toBe("unchanged");
    });

    it("reports a moved timestamp as changed", () => {
        expect(classifyStampChange(
            obs("2026-08-18T10:00:00Z", 12),
            obs("2026-08-18T10:04:31Z", 12)
        )).toBe("changed");
    });

    it("reports a changed count as changed even when the timestamp holds still", () => {
        // The deletion case, and the whole reason itemCount is carried alongside
        // the stamp. Deleting an item does not move a maximum modified time, so a
        // timestamp on its own misses deletions entirely.
        expect(classifyStampChange(
            obs("2026-08-18T10:00:00Z", 12),
            obs("2026-08-18T10:00:00Z", 11)
        )).toBe("changed");
    });

    it("reports a count increase as changed", () => {
        // A newly added item whose modified time somehow sorts no later than the
        // previous maximum, e.g. a backdated import.
        expect(classifyStampChange(
            obs("2026-08-18T10:00:00Z", 12),
            obs("2026-08-18T10:00:00Z", 13)
        )).toBe("changed");
    });

    it("handles a null stamp on either side", () => {
        // An empty subtree has no maximum modified time. Going from empty to
        // populated, or back, is a change.
        expect(classifyStampChange(obs(null, 0), obs(null, 0))).toBe("unchanged");
        expect(classifyStampChange(obs(null, 0), obs("2026-08-18T10:00:00Z", 1)))
            .toBe("changed");
        expect(classifyStampChange(obs("2026-08-18T10:00:00Z", 1), obs(null, 0)))
            .toBe("changed");
    });

    it("compares stamps as opaque strings, not as parsed dates", () => {
        // Two spellings of the same instant count as changed. That is deliberate:
        // these are tokens echoed back from the server, and any difference is
        // enough to justify a closer look. Treating them as equal would require
        // date parsing whose timezone and precision behaviour could only ever
        // turn a real change into a missed one.
        expect(classifyStampChange(
            obs("2026-08-18T10:00:00Z", 5),
            obs("2026-08-18T10:00:00.000Z", 5)
        )).toBe("changed");
    });
});
