/**
 * Recognizing the tree items that stand for a whole unit of Rock content, such
 * as one mobile app or the Lava Shortcodes collection, from the shape of their
 * descriptor URI.
 *
 * Backup to GitHub offers exactly these items, and the Servers list uses the
 * theme shape to label a theme's build action. These regular expressions match
 * server URI shapes, so they are a contract with the server: if the server
 * renames a path, the match changes with no error on either side.
 *
 * Pure string matching, with no editor dependency.
 */

/**
 * Whether a tree-node URI points at the root of a Rock mobile app.
 *
 * Mobile-app roots live at `/mobileapps/app/<id>` in the Magnus API tree.
 * Descendants under the app (page-settings, blocks, layouts, etc.) do not
 * match, and neither do other top-level groupings like web pages or content
 * channels.
 */
export function isMobileAppNodeUri(uri: string | undefined | null): boolean {
    if (!uri) {
        return false;
    }
    // After the numeric app id, the URI must end (optionally with a
    // trailing slash, query, or fragment). A slash followed by *more*
    // path means we're on a descendant node, which we don't want to
    // match.
    return /\/mobileapps\/app\/\d+\/?(?:[?#]|$)/i.test(uri);
}

/**
 * Whether a tree-node URI points at the AI Skills collection root.
 *
 * The AI Skills VFS handler exposes a single top-level collection node at
 * `/api/TriumphTech/Magnus/GetTreeItems/aiskills/`. Unlike mobile apps, where
 * each app is its own unit, AI Skills are handled as a single collection.
 * Descendants under the collection (`/aiskills/skill/<id>`, individual tool
 * URIs) do not match.
 */
export function isAISkillsCollectionNodeUri(uri: string | undefined | null): boolean {
    if (!uri) {
        return false;
    }
    // The collection root URI ends with `/aiskills/` (or `/aiskills`)
    // optionally followed by query/fragment. A slash followed by more
    // path puts us on a per-skill or per-tool descendant.
    return /\/GetTreeItems\/aiskills\/?(?:[?#]|$)/i.test(uri);
}

/**
 * Whether a tree-node URI points at the root of a Rock website theme.
 *
 * Theme roots live at `/themes/theme/<ThemeName>` in the Magnus API tree.
 * The VFS root (`/themes/` or `/themes`) and any descendant subfolders
 * inside a theme do not match; only the theme directory itself does. Theme
 * names may contain spaces and other URL-encoded characters, so the regex
 * accepts any non-slash characters between `theme/` and the next slash,
 * query, or fragment.
 */
export function isThemeNodeUri(uri: string | undefined | null): boolean {
    if (!uri) {
        return false;
    }
    return /\/themes\/theme\/[^/?#]+\/?(?:[?#]|$)/i.test(uri);
}

/**
 * Whether a tree-node URI points at the Persisted Datasets collection root.
 *
 * The Persisted Datasets VFS handler exposes a single top-level collection
 * node at `/api/TriumphTech/Magnus/GetTreeItems/persisteddatasets/`. Like AI
 * Skills, datasets are handled as a single collection. Descendants under the
 * collection (`/persisteddatasets/dataset/<id>`, individual file URIs) do not
 * match.
 */
export function isPersistedDatasetsCollectionNodeUri(uri: string | undefined | null): boolean {
    if (!uri) {
        return false;
    }
    return /\/GetTreeItems\/persisteddatasets\/?(?:[?#]|$)/i.test(uri);
}

/**
 * Whether a tree-node URI points at the Lava Shortcodes collection root.
 *
 * Shortcodes are handled as a collection, like AI Skills, because each one is
 * a small folder of two files. Descendants (`/shortcodes/shortcode/<id>`) do
 * not match.
 */
export function isShortcodesCollectionNodeUri(uri: string | undefined | null): boolean {
    if (!uri) {
        return false;
    }
    return /\/GetTreeItems\/shortcodes\/?(?:[?#]|$)/i.test(uri);
}

/**
 * Whether a tree-node URI points at a Lava application root.
 *
 * Handled per application rather than as a collection, because each one is a
 * self-contained unit with its own endpoints and blocks. Note the doubled
 * segment: the filesystem identifier is `lavaapplication` and so is the path
 * kind, so a real URI reads `/lavaapplication/lavaapplication/<id>`.
 */
export function isLavaApplicationNodeUri(uri: string | undefined | null): boolean {
    if (!uri) {
        return false;
    }
    return /\/lavaapplication\/lavaapplication\/\d+\/?(?:[?#]|$)/i.test(uri);
}

/**
 * Whether a tree-node URI points at an Apple TV app root.
 *
 * Same shape as mobile apps, one unit per app.
 */
export function isAppleTvAppNodeUri(uri: string | undefined | null): boolean {
    if (!uri) {
        return false;
    }
    return /\/appletvapps\/app\/\d+\/?(?:[?#]|$)/i.test(uri);
}
