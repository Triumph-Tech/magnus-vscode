/**
 * When a 403 from the Magnus plugin is worth one fresh sign-in.
 *
 * The plugin answers 403 when it does not recognise the session (for example
 * after the computer moved to another network) as well as when access is
 * really denied. A fresh sign-in fixes the first and changes nothing for the
 * second, so it is tried at most once per server in a while: a real refusal
 * then costs one extra sign-in every few minutes, never a storm of them.
 *
 * Pure, so the rule is tested without a server. `api.ts` keeps the times.
 */

/** At most one fresh sign-in after a 403, per server, in this long. */
export const FORBIDDEN_SIGN_IN_GAP_MS = 5 * 60 * 1000;

/**
 * Whether a 403 may lead to a fresh sign-in now, given when the last such
 * sign-in was tried for the same server (undefined when never).
 */
export function maySignInAfterForbidden(lastTriedAt: number | undefined, now: number, gapMs: number = FORBIDDEN_SIGN_IN_GAP_MS): boolean {
    if (lastTriedAt === undefined) {
        return true;
    }
    if (now < lastTriedAt) {
        // The clock went back; a stored time in the future must not block forever.
        return true;
    }
    return now - lastTriedAt >= gapMs;
}
