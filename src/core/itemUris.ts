/**
 * How one server item is addressed in each place that needs to name it.
 *
 * A descriptor's `uri` is whatever the server sent. Cloud mode turns it into a
 * `ttmagnus(s)://` resource for the editor and back into a web URL to read and
 * write. Pending changes need the same translation outside VS Code, so it
 * lives here with no editor dependency. The rules mirror
 * `magnusTreeDataProvider.ts` exactly; if one changes, both must.
 */

const MAGNUS_API_PREFIX = "/api/triumphtech/magnus";

/** Reduce a server URL to `scheme://authority`, lowercased. */
export function normalizeServer(serverUrl: string): string {
    const trimmed = serverUrl.trim();
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const schemeEnd = withScheme.indexOf("://");
    const scheme = withScheme.substring(0, schemeEnd).toLowerCase();
    const rest = withScheme.substring(schemeEnd + 3);
    const slash = rest.indexOf("/");
    const authority = (slash === -1 ? rest : rest.substring(0, slash)).toLowerCase();

    return `${scheme}://${authority}`;
}

/** The path a descriptor URI has once the Magnus API prefix is dropped. */
export function resourcePathForItem(itemUri: string): string {
    if (itemUri.toLowerCase().startsWith(MAGNUS_API_PREFIX)) {
        return itemUri.substring(MAGNUS_API_PREFIX.length);
    }

    return itemUri;
}

/** The web URL that reads and writes an item's content. */
export function contentUrlForItem(serverUrl: string, itemUri: string): string {
    if (itemUri.includes("://")) {
        return itemUri;
    }

    return `${normalizeServer(serverUrl)}/api/TriumphTech/Magnus${resourcePathForItem(itemUri)}`;
}

/** The cloud-mode editor URI for a content web URL, or null if it is not one. */
export function cloudUriForContentUrl(contentUrl: string): string | null {
    const match = /^(https?):\/\/([^/]+)(\/.*)$/i.exec(contentUrl);

    if (!match || !match[3].toLowerCase().startsWith(MAGNUS_API_PREFIX)) {
        return null;
    }

    const scheme = match[1].toLowerCase() === "https" ? "ttmagnuss" : "ttmagnus";

    return `${scheme}://${match[2]}${match[3].substring(MAGNUS_API_PREFIX.length)}`;
}

/** The content web URL behind a cloud-mode editor URI. */
export function contentUrlForCloudUri(scheme: string, authority: string, pathAndQuery: string): string {
    const webScheme = scheme === "ttmagnuss" ? "https" : "http";

    return `${webScheme}://${authority}/api/TriumphTech/Magnus${pathAndQuery}`;
}

/** The last path segment, used as a file name so editors pick a language. */
export function fileNameForContentUrl(contentUrl: string): string {
    const withoutQuery = contentUrl.split(/[?#]/)[0];
    const name = withoutQuery.substring(withoutQuery.lastIndexOf("/") + 1);

    try {
        return decodeURIComponent(name) || "content";
    }
    catch {
        return name || "content";
    }
}
