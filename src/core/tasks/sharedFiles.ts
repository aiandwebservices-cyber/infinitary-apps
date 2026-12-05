import type { WorkShape } from "@shared/routingPolicy";
import type { TaskRecord } from "../storage/taskRecords";
import { keyOrId } from "./taskWriter";

/** A planned path names a file, or a folder when it ends in a slash. */
export const touches = (planned: string, file: string) =>
  planned.endsWith("/") ? file.startsWith(planned) : file === planned;

/**
 * The first path two `planned_files` lists share, the narrower of a pair
 * when one is a folder holding the other; none when they share nothing.
 */
export function sharedPlannedFile(
  waiter: readonly string[] = [],
  blocker: readonly string[] = [],
): string | undefined {
  for (const a of waiter)
    for (const b of blocker) {
      if (touches(a, b)) return b;
      if (touches(b, a)) return a;
    }
  return undefined;
}

/** The waiter as the rule reads it: a filed record, or the one create_task is about to file. */
export type Waiter = Pick<TaskRecord, "kind" | "repoId"> & {
  id?: string;
  key?: string;
  shape: Pick<WorkShape, "planned_files" | "side_effect" | "branch_from" | "needs_merge"> | null;
};

/**
 * Why a `blocks` wait from `blocker` to `waiter` is refused (docs/task-graph.md,
 * "A wait names a shared file"); none when the rule allows it. The rule covers
 * work in a project the setting names, waiting on work in the same project.
 * A side-effect task, a part built on its blocker and a wait that needs the
 * merge keep their waits, as they do in `releaseDisjointWaits`.
 */
export function unsharedWaitRefusal(
  waiter: Waiter,
  blocker: TaskRecord,
  needsSharedFile: ((repoId: string) => boolean) | undefined,
): string | undefined {
  const shape = waiter.shape;
  if (!waiter.repoId || !needsSharedFile?.(waiter.repoId)) return undefined;
  if (waiter.kind !== "work" || blocker.kind !== "work" || blocker.repoId !== waiter.repoId)
    return undefined;
  if (shape?.side_effect || shape?.branch_from || shape?.needs_merge?.includes(blocker.id))
    return undefined;
  if (sharedPlannedFile(shape?.planned_files, blocker.shape?.planned_files)) return undefined;
  // i18n-exempt: a tool answer served to the first mate, not shown to a person
  const name = waiter.key || waiter.id || "the new task";
  // i18n-exempt: a tool answer served to the first mate, not shown to a person
  return `Refused: ${keyOrId(blocker)} blocks ${name} names no shared planned file. In this project a blocks wait needs both tasks' planned_files to share a path (a file, or a folder ending in /); an order of work alone is not a wait, so both start at once. Set planned_files on both when they change the same file, or file it without this wait.`;
}
