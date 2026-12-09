/**
 * Choose What to Back Up: one list per server of every item that can be
 * backed up, with the ones already backed up ticked.
 *
 * The items are found by following the descriptors the server sends, from
 * the top of the tree down one level, the same items that offer Back Up to
 * GitHub on a right-click (`isBackupRootUri`). Nothing here builds a URL.
 *
 * Only an item that was shown and then unticked is stopped. An item backed up
 * but not found this time (renamed, gone, or under a folder that could not be
 * listed) is shown ticked as not found, so a listing that came back short
 * never stops a backup by itself.
 */

import {
    isAISkillsCollectionNodeUri,
    isAppleTvAppNodeUri,
    isLavaApplicationNodeUri,
    isMobileAppNodeUri,
    isPersistedDatasetsCollectionNodeUri,
    isShortcodesCollectionNodeUri,
    isThemeNodeUri
} from "../rootUris";
import { compareText } from "./backupPaths";
import { findRoot, IBackupRoot, IBackupServerSetup, sameSegments } from "./backupSetup";
import { FetchChildren, isBackupRootUri } from "./backupSource";
import { serverHost, type IBackupTarget } from "./commitMessages";

/** How far below the top of the tree items are looked for: a top level folder and the items in it. */
export const CHOICE_MAX_DEPTH = 2;

/** The groups of the list, in the order shown. `missing` holds items backed up but not found this time. */
export const BACKUP_KINDS = ["mobile", "appletv", "theme", "lava", "collection", "missing"] as const;
export type BackupKind = typeof BACKUP_KINDS[number];

const KIND_LABELS: Record<BackupKind, string> = {
    mobile: "Mobile Apps",
    appletv: "Apple TV Apps",
    theme: "Themes",
    lava: "Lava Applications",
    collection: "Collections",
    missing: "Not found on the server right now"
};

/** The heading of a group in the list. */
export function backupKindLabel(kind: BackupKind): string {
    return KIND_LABELS[kind];
}

/** Which group an item belongs to, from its descriptor URI. Null when it cannot be backed up. */
export function backupKindOf(uri: string | null | undefined): Exclude<BackupKind, "missing"> | null {
    if (isMobileAppNodeUri(uri)) {
        return "mobile";
    }
    if (isAppleTvAppNodeUri(uri)) {
        return "appletv";
    }
    if (isThemeNodeUri(uri)) {
        return "theme";
    }
    if (isLavaApplicationNodeUri(uri)) {
        return "lava";
    }
    if (isShortcodesCollectionNodeUri(uri) || isAISkillsCollectionNodeUri(uri) || isPersistedDatasetsCollectionNodeUri(uri)) {
        return "collection";
    }
    return null;
}

/** An item on the server that can be backed up. */
export interface IBackupCandidate {
    displaySegments: string[];
    uri: string;
    kind: Exclude<BackupKind, "missing">;
}

/**
 * The items on a server that can be backed up, and the folders that could
 * not be listed (by their display names), so the person can be told some
 * items may be missing. The top of the tree failing is an error.
 */
export async function findBackupCandidates(fetchChildren: FetchChildren): Promise<{ candidates: IBackupCandidate[]; unlisted: string[] }> {
    const candidates: IBackupCandidate[] = [];
    const unlisted: string[] = [];

    const visit = async (uri: string | undefined, parents: string[]): Promise<void> => {
        const children = await fetchChildren(uri);
        const below: Promise<void>[] = [];

        for (const child of children) {
            if (!child.isFolder || !child.uri) {
                continue;
            }

            const segments = [...parents, child.displayName];
            const kind = isBackupRootUri(child.uri) ? backupKindOf(child.uri) : null;

            if (kind) {
                candidates.push({ displaySegments: segments, uri: child.uri, kind });
            }
            else if (segments.length < CHOICE_MAX_DEPTH) {
                const childUri = child.uri;

                below.push(visit(childUri, segments).catch(() => {
                    unlisted.push(child.displayName);
                }));
            }
        }

        await Promise.all(below);
    };

    await visit(undefined, []);

    return { candidates, unlisted: unlisted.sort(compareText) };
}

/** One line of the list. */
export interface IBackupChoice {
    /** Stable within one list, for matching what was picked. */
    key: string;
    kind: BackupKind;
    /** The item as found on the server now. Null for an item backed up but not found. */
    candidate: IBackupCandidate | null;
    /** The item's entry in the backup setup. Null when it is not backed up. */
    root: IBackupRoot | null;
    /** Whether it starts ticked: it is backed up now. */
    picked: boolean;
}

/** The name shown for a line: the item's own display name. */
export function choiceLabel(choice: IBackupChoice): string {
    const segments = choice.candidate?.displaySegments ?? choice.root?.displaySegments ?? [];

    return segments.length > 0 ? segments[segments.length - 1] : "";
}

/** The grey words after a line's name. */
export function choiceDescription(choice: IBackupChoice): string {
    if (choice.kind === "missing") {
        return "not found on the server right now";
    }
    if (!choice.root) {
        return "";
    }
    // The tick says it is backed up.
    return "";
}

/** Every line of the list, grouped by kind in `BACKUP_KINDS` order and by name within a group. */
export function backupChoices(candidates: readonly IBackupCandidate[], setup: IBackupServerSetup | undefined): IBackupChoice[] {
    const choices: IBackupChoice[] = [];
    const matched = new Set<IBackupRoot>();

    for (const candidate of candidates) {
        const root = findRoot(setup, candidate.displaySegments, candidate.uri);

        // Two items on the server cannot both stand for one setup entry.
        const usable = root && !matched.has(root) ? root : undefined;

        if (usable) {
            matched.add(usable);
        }
        choices.push({ key: "", kind: candidate.kind, candidate, root: usable ?? null, picked: !!usable });
    }

    for (const root of setup?.roots ?? []) {
        if (!matched.has(root)) {
            choices.push({ key: "", kind: "missing", candidate: null, root, picked: true });
        }
    }

    const order = (kind: BackupKind): number => BACKUP_KINDS.indexOf(kind);
    const path = (choice: IBackupChoice): string => (choice.candidate?.displaySegments ?? choice.root?.displaySegments ?? []).join("\n");

    return choices
        .sort((a, b) => order(a.kind) - order(b.kind) || compareText(choiceLabel(a), choiceLabel(b)) || compareText(path(a), path(b)))
        .map((choice, index) => ({ ...choice, key: String(index) }));
}

/** What to change once the person accepts the list. */
export interface IBackupChoiceChanges {
    /** Items ticked that are not backed up yet. */
    add: IBackupCandidate[];
    /** Setup entries that were shown ticked and are now unticked. */
    stop: IBackupRoot[];
}

/**
 * From the lines shown and the keys picked: ticked lines without a setup
 * entry are added, and unticked lines with one are stopped. A line that was
 * never shown is never stopped.
 */
export function backupChoiceChanges(choices: readonly IBackupChoice[], pickedKeys: ReadonlySet<string>): IBackupChoiceChanges {
    const add: IBackupCandidate[] = [];
    const stop: IBackupRoot[] = [];

    for (const choice of choices) {
        const isPicked = pickedKeys.has(choice.key);

        if (isPicked && !choice.root && choice.candidate) {
            if (!add.some(a => sameSegments(a.displaySegments, choice.candidate!.displaySegments))) {
                add.push(choice.candidate);
            }
        }
        else if (!isPicked && choice.root) {
            stop.push(choice.root);
        }
    }

    return { add, stop };
}

function lastName(segments: readonly string[]): string {
    return segments.length > 0 ? segments[segments.length - 1] : "";
}

/** "A", "A and B", "A, B and C". */
export function nameList(names: readonly string[]): string {
    if (names.length <= 1) {
        return names[0] ?? "";
    }
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The title of the list. */
export function choiceTitle(serverUrl: string): string {
    return `Choose What to Back Up on ${serverHost(serverUrl)}`;
}

export const CHOICE_PLACEHOLDER = "Tick the items to back up to GitHub. Untick an item to stop backing it up.";

export const CHOICE_NOTHING_FOUND_MESSAGE = "Magnus found nothing on this server that can be backed up. Mobile apps, Apple TV apps, themes, Lava applications, Lava shortcodes, AI skills and persisted datasets can be.";

/** Some folders could not be listed, so items in them are not in the list. */
export function unlistedMessage(serverUrl: string, unlisted: readonly string[]): string {
    return `Magnus could not list ${nameList(unlisted)} on ${serverHost(serverUrl)}, so items there are not in the list. Items already backed up there stay backed up.`;
}

/** The question before stopping, which says what happens to the files already on GitHub. */
export function stopChoiceQuestion(stop: readonly IBackupRoot[]): string {
    return `Stop backing up ${nameList(stop.map(r => lastName(r.displaySegments)))}?`;
}

export function stopChoiceDetail(stop: readonly IBackupRoot[], add: readonly IBackupCandidate[], target: IBackupTarget): string {
    const files = stop.length === 1 ? "Its files" : "Their files";
    const lines = [`Nothing is deleted from ${target.owner}/${target.repo}. ${files} already backed up stay there, and Magnus stops updating them.`];

    if (add.length > 0) {
        lines.push(`${nameList(add.map(a => lastName(a.displaySegments)))} will start being backed up.`);
    }
    return lines.join("\n\n");
}

export const STOP_CHOICE_BUTTON = "Stop Backing Up";

/** The status bar note once the list is applied. */
export function choiceAppliedStatus(changes: IBackupChoiceChanges): string {
    const parts: string[] = [];

    if (changes.add.length > 0) {
        parts.push(`Backing up ${nameList(changes.add.map(a => lastName(a.displaySegments)))}.`);
    }
    if (changes.stop.length > 0) {
        const files = changes.stop.length === 1 ? "Its files are" : "Their files are";

        parts.push(`Stopped backing up ${nameList(changes.stop.map(r => lastName(r.displaySegments)))}. ${files} still in the repository.`);
    }
    return parts.length > 0 ? parts.join(" ") : "Nothing to change in the backup.";
}
