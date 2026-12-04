import type { TaskService } from "../tasks/taskService";
import type { WorkspaceService } from "../workspace/workspaceService";

export type DisjointWaitsHost = {
  tasks: Pick<TaskService, "listOpen" | "graph">;
  workspace: Pick<WorkspaceService, "branchHead" | "reviewChangedFiles">;
};

/** A planned path names a file, or a folder when it ends in a slash. */
const touches = (planned: string, file: string) =>
  planned.endsWith("/") ? file.startsWith(planned) : file === planned;

/**
 * Ends a `blocks` wait that is proven to share no file (docs/task-graph.md,
 * "A wait that shares no file"): an unstarted task's `planned_files` against
 * the files its started blocker's branch changes. Only a typed fact releases
 * a wait; a blocker with no commits yet, on another computer or in another
 * repository, a task with no plan, a part built on its blocker, a
 * side-effect task or a wait that needs the merge is unknown, and holds.
 */
export function releaseDisjointWaits({
  tasks,
  workspace,
}: DisjointWaitsHost): Promise<void> | undefined {
  // Read before any await, so a sweep with nothing to read yields nowhere (the quit waits on it).
  const pairs = tasks.listOpen().flatMap((record) => {
    const planned = record.shape?.planned_files;
    if (record.kind !== "work" || !planned?.length) return [];
    if (record.shape?.side_effect || record.shape?.branch_from) return [];
    return tasks.graph
      .liveBlocks(record.id)
      .map(({ task: blocker }) => ({ record, planned, blocker }))
      .filter(
        ({ blocker }) =>
          blocker.status === "active" &&
          blocker.branch &&
          !blocker.deviceId &&
          blocker.repoId === record.repoId &&
          !record.shape?.needs_merge?.includes(blocker.id),
      );
  });
  if (!pairs.length) return undefined;
  return (async () => {
    for (const { record, planned, blocker } of pairs) {
      const head = await workspace
        .branchHead(blocker.repoDir, blocker.branch ?? "")
        .catch(() => null);
      const changed = head
        ? await workspace.reviewChangedFiles(blocker.repoDir, head).catch(() => null)
        : null;
      // No changed file yet is no proof: the blocker has not begun.
      if (!changed?.length || changed.some((file) => planned.some((p) => touches(p, file))))
        continue;
      // i18n-exempt: a task event's text, English like every host-written event
      tasks.graph.unlink(
        blocker.id,
        record.id,
        "blocks",
        "host",
        `its branch changes none of this task's planned files (${changed.length} changed)`,
      );
    }
  })();
}
