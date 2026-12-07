/**
 * Finding a server item by the names a person sees in the Magnus tree.
 *
 * The server hands out opaque URIs and the client must not build them, so a
 * readable path such as `/Mobile Applications/My App/Pages/Home` is resolved by
 * walking the tree one level at a time and matching display names.
 */

export type TreeItem = {
    displayName: string;
    uri?: string | null;
    isFolder: boolean;
};

export type ListChildren = (parentUri: string | null) => Promise<TreeItem[]>;

export class PathNotFoundError extends Error {
    public readonly available: string[];

    public constructor(segment: string, parentPath: string, available: string[]) {
        super(`Nothing named "${segment}" under ${parentPath === "" ? "/" : parentPath}.`);
        this.name = "PathNotFoundError";
        this.available = available;
    }
}

/** Split a display path into its names. Leading and trailing slashes are optional. */
export function splitDisplayPath(path: string): string[] {
    return path.split("/").map(part => part.trim()).filter(part => part !== "");
}

export function joinDisplayPath(segments: string[]): string {
    return `/${segments.join("/")}`;
}

function pickChild(children: TreeItem[], segment: string): TreeItem | undefined {
    return children.find(child => child.displayName === segment)
        ?? children.find(child => child.displayName.toLowerCase() === segment.toLowerCase());
}

export type ResolvedItem = {
    /** Null for the server root. */
    item: TreeItem | null;
    /** The path with each name spelled as the server spells it. */
    displayPath: string;
};

/** Walk from the root to the item a display path names. */
export async function resolveDisplayPath(listChildren: ListChildren, path: string): Promise<ResolvedItem> {
    const walked: string[] = [];
    let current: TreeItem | null = null;

    for (const segment of splitDisplayPath(path)) {
        if (current && (!current.isFolder || !current.uri)) {
            throw new PathNotFoundError(segment, joinDisplayPath(walked), []);
        }

        const children = await listChildren(current ? current.uri ?? null : null);
        const next = pickChild(children, segment);

        if (!next) {
            throw new PathNotFoundError(segment, walked.length === 0 ? "" : joinDisplayPath(walked), children.map(c => c.displayName));
        }

        walked.push(next.displayName);
        current = next;
    }

    return { item: current, displayPath: walked.length === 0 ? "/" : joinDisplayPath(walked) };
}
