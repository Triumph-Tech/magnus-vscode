/**
 * One backup at a time per repository and branch.
 *
 * Two runs into the same branch would each read it, then race to move it;
 * the loser would read again and redo its work. Running them one after the
 * other is simpler and costs nothing in practice.
 */

import type { IBackupTarget } from "./commitMessages";

/** The key runs are serialized on: repository and branch, ignoring letter case of the repository. */
export function queueKey(target: Pick<IBackupTarget, "owner" | "repo" | "branch">): string {
    return `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}\n${target.branch}`;
}

export class BackupQueue {
    private readonly tails = new Map<string, Promise<unknown>>();
    private readonly counts = new Map<string, number>();

    /** Whether a run for this key is running or waiting. */
    public isBusy(key: string): boolean {
        return (this.counts.get(key) ?? 0) > 0;
    }

    /** Run `task` after every earlier task for the same key has finished, whether it worked or not. */
    public run<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.tails.get(key) ?? Promise.resolve();
        const result = previous.catch(() => undefined).then(task);
        const tail = result.catch(() => undefined).finally(() => {
            const left = (this.counts.get(key) ?? 1) - 1;

            if (left <= 0) {
                this.counts.delete(key);
                if (this.tails.get(key) === tail) {
                    this.tails.delete(key);
                }
            }
            else {
                this.counts.set(key, left);
            }
        });

        this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
        this.tails.set(key, tail);

        return result;
    }
}
