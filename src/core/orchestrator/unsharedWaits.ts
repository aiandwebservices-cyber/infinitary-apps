import { unsharedWaitRefusal } from "../tasks/sharedFiles";
import type { TaskService } from "../tasks/taskService";

/** The setting that marks the one-time drop below as done. */
export const UNSHARED_WAITS_DROPPED_FLAG = "unshared-waits-dropped";

/**
 * Ends each live `blocks` wait on unstarted work that the shared-file rule
 * would refuse now (docs/task-graph.md, "A wait names a shared file"), as the
 * first mate's `link_tasks remove` does; each waiter's timeline records why.
 * The host runs it once, for the waits made before the rule. Returns how many ended.
 */
export function dropUnsharedWaits(
  tasks: Pick<TaskService, "listOpen" | "graph">,
  needsSharedFile: (repoId: string) => boolean,
): number {
  let dropped = 0;
  for (const record of tasks.listOpen())
    for (const { task: blocker } of tasks.graph.liveBlocks(record.id)) {
      if (!unsharedWaitRefusal(record, blocker, needsSharedFile)) continue;
      // i18n-exempt: a task event's text, English like every host-written event
      const why = "the two tasks name no shared planned file, so both start at once";
      if (tasks.graph.unlink(blocker.id, record.id, "blocks", "host", why)) dropped++;
    }
  return dropped;
}
