/**
 * Helpers for the saved server list (`KnownServers`).
 */

/**
 * Reduce a server URL to a stable comparison key.
 *
 * `KnownServers` entries are normalized to `scheme://authority` when added
 * (`commands.ts`), but a URL can arrive in another form, for example with a
 * trailing slash or a path. Comparing raw strings would treat a server that
 * is already listed as a new one, so both sides get normalized here.
 *
 * Host is lowercased because DNS is case-insensitive; the path is dropped
 * because the server identity is the origin.
 */
export function normalizeServerUrl(serverUrl: string): string {
    const trimmed = serverUrl.trim();
    const schemeEnd = trimmed.indexOf("://");

    if (schemeEnd === -1) {
        return trimmed.replace(/\/+$/, "").toLowerCase();
    }

    const scheme = trimmed.substring(0, schemeEnd).toLowerCase();
    const afterScheme = trimmed.substring(schemeEnd + 3);
    const firstSlash = afterScheme.indexOf("/");
    const authority = firstSlash === -1 ? afterScheme : afterScheme.substring(0, firstSlash);

    return `${scheme}://${authority.toLowerCase()}`;
}

/** Whether a URL appears in the saved server list, comparing normalized forms. */
export function isServerKnown(knownServers: string[], serverUrl: string): boolean {
    const target = normalizeServerUrl(serverUrl);
    return knownServers.some(known => normalizeServerUrl(known) === target);
}

/**
 * Add a URL to the saved server list if it is not already there.
 *
 * Returns whether the list changed, so callers can skip firing a tree refresh
 * for a no-op. `reauthenticateServer` saves credentials but never touches this
 * list, which is why `promptAndLogin` has to do it explicitly: otherwise you
 * end up with working credentials for a server the tree refuses to show.
 */
export async function addKnownServer(
    globalState: { get<T>(key: string, fallback: T): T; update(key: string, value: unknown): Thenable<void> },
    serverUrl: string
): Promise<boolean> {
    const known = globalState.get<string[]>("KnownServers", []);
    if (isServerKnown(known, serverUrl)) {
        return false;
    }
    await globalState.update("KnownServers", [...known, normalizeServerUrl(serverUrl)]);
    return true;
}
