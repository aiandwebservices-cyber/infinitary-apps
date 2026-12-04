import type { TaskRecord } from "../storage/taskRecords";
import { TaskGraph } from "../tasks/taskGraph";
import type { TaskService } from "../tasks/taskService";
import { git } from "../workspace/git";
import type { DispatchBase, WorkspaceService } from "../workspace/workspaceService";
import { reviewCoversHead } from "./reviewCarry";
import type { TypedWake } from "./wakes";

/**
 * A wait that stacks (docs/task-graph.md): a task whose only wait is a
 * blocker that passed review and pushed that version starts on it, before
 * the blocker merges. The `blocks` edge stays, so the task's merge still
 * follows its blocker. The setting is `settings.getFlag(STACKING_OFF_FLAG)`.
 */
export const STACKING_OFF_FLAG = "stacked-starts-off";

export type StackedHost = {
  tasks: Pick<TaskService, "listOpen" | "graph" | "placement" | "resolve">;
  /** False when the setting turned stacking off. */
  enabled(): boolean;
  /** Whether the task would start on this Mac: the blocker's working copy is here. */
  here(record: TaskRecord): boolean;
};

/**
 * The version of `blocker` a task may stack on: started on this computer,
 * its review passed at the very version the pull request offers, and that
 * version pushed (a pull request is open and the branch holds nothing
 * unpushed). Anything else is not known to be reviewed and pushed.
 */
function stackableVersion(blocker: TaskRecord): { branch: string; head: string } | undefined {
  const delivery = blocker.delivery;
  if (blocker.status !== "active" || blocker.kind !== "work" || blocker.deviceId) return undefined;
  if (!blocker.branch || !delivery?.prNumber || !delivery.headSha || delivery.unpushed)
    return undefined;
  if (delivery.reviewVerdict !== "pass" || !reviewCoversHead(delivery, delivery.headSha))
    return undefined;
  return { branch: blocker.branch, head: delivery.headSha };
}

/**
 * Marks each unstarted task whose one wait is a stackable blocker with the
 * version it starts on (`shape.stacked_on`); the ready query lists it from
 * then on (`TaskGraph.stackedBlocker`). Needs a typed fact for each: a task
 * with other waits, one that needs its blocker merged, a side-effect task,
 * one that would start on another computer or built on another branch is left to
 * wait for the merge.
 */
export function markStackedStarts({ tasks, enabled, here }: StackedHost): void {
  if (!enabled()) return;
  for (const record of tasks.listOpen()) {
    const shape = record.shape;
    if (record.kind !== "work" || record.gate || record.startPolicy !== "when-ready") continue;
    if (shape?.stacked_on || shape?.side_effect || shape?.branch_from || shape?.runs_on_ask)
      continue;
    const waits = tasks.graph.waitingOn(record.id);
    const blocker = waits.length === 1 ? waits[0] : undefined;
    if (!blocker || blocker.repoId !== record.repoId || !here(record)) continue;
    if (shape?.needs_merge?.some((ref) => tasks.resolve(ref)?.id === blocker.id)) continue;
    const version = stackableVersion(blocker);
    if (version)
      tasks.placement.setStackedOn(record.id, { task: blocker.key || blocker.id, ...version });
  }
}

/**
 * The base a marked task starts on, fetched from its blocker's pushed branch,
 * with the task event that names it. Undefined when the task starts on the
 * default branch: it has no mark, or its blocker closed before the start,
 * which ends the mark.
 */
export async function stackedStartBase(
  tasks: Pick<TaskService, "graph" | "placement" | "note" | "resolve">,
  workspace: Pick<WorkspaceService, "approvedBaseAt">,
  record: TaskRecord,
  repo: () => Promise<string>,
): Promise<DispatchBase | undefined> {
  const stack = record.shape?.stacked_on;
  if (!stack) return undefined;
  if (!tasks.graph.stackedBlocker(record)) {
    tasks.placement.setStackedOn(record.id, null);
    return undefined;
  }
  const base = await workspace.approvedBaseAt(
    await repo(),
    stack.head,
    stack.branch,
    "origin",
    "reviewed",
  );
  recordStackedStart(tasks, record);
  return base;
}

/** The task event of a start on a blocker's version: it names the base. */
export function recordStackedStart(
  tasks: Pick<TaskService, "note" | "resolve">,
  record: Pick<TaskRecord, "id" | "shape">,
): void {
  const mark = record.shape?.stacked_on;
  if (!mark) return;
  const blocker = tasks.resolve(mark.task);
  // i18n-exempt: a task event's text, English like every host-written event
  const text = `starts stacked on ${mark.task}'s reviewed version ${mark.head.slice(0, 7)} of ${mark.branch}; ${mark.task} has not merged, so this task's own merge follows it`;
  tasks.note(record.id, text, {
    news: true,
    data: { stackedOn: mark },
    ...(blocker ? { about: [blocker.id] } : {}),
  });
}

/**
 * The steer a stacked task hears once for each fact that moves its base: its
 * blocker merged, so the task rebases onto the default branch; the blocker
 * was dropped or closed with nothing merged, or its branch changed after
 * review, so the task rebases onto what is left or restarts from the default
 * branch. Undefined while the blocker stands as it was reviewed.
 */
export function stackedSteer(
  tasks: Pick<TaskService, "resolve">,
  record: Pick<TaskRecord, "shape">,
): TypedWake | undefined {
  const mark = record.shape?.stacked_on;
  const blocker = mark ? tasks.resolve(mark.task) : undefined;
  if (!mark || !blocker) return undefined;
  const base = { key: blocker.key || blocker.id, title: blocker.title, ...mark };
  const closed = blocker.status === "done" || blocker.status === "dropped";
  const state = closed ? (TaskGraph.workMerged(blocker) ? "merged" : "dropped") : "changed";
  const now = blocker.delivery?.headSha;
  if (state === "changed" && (!now || now === mark.head)) return undefined;
  return {
    facts: {
      kind: "stacked-base",
      state,
      base: { key: base.key, title: base.title, branch: mark.branch, head: mark.head },
      ...(state === "changed" && now ? { now } : {}),
    },
    once: `stacked-base:${blocker.id}:${state}:${state === "changed" ? now : mark.head}`,
  };
}

/** Whether `head` is in the history of the working copy's checked-out commit; null when it cannot say. */
async function holdsHead(dir: string, head: string): Promise<boolean | null> {
  const here = await git(dir, ["cat-file", "-e", `${head}^{commit}`]).then(
    () => true,
    () => false,
  );
  if (!here) return null;
  return git(dir, ["merge-base", "--is-ancestor", head, "HEAD"]).then(
    () => true,
    () => false,
  );
}

/**
 * The refusal that keeps a stacked task from opening or updating its change
 * once its blocker closed while its branch still carries the blocker's
 * reviewed version: the task rebases onto the default branch first. A branch
 * that no longer holds that version ends the stack. Undefined when nothing
 * stands in the way, git cannot say, or the task runs on another computer.
 */
export async function stackedRefusal(
  tasks: Pick<TaskService, "resolve" | "placement">,
  record: Pick<TaskRecord, "id" | "shape" | "worktreeDir" | "deviceId">,
  holds: (dir: string, head: string) => Promise<boolean | null> = holdsHead,
): Promise<string | undefined> {
  const mark = record.shape?.stacked_on;
  const blocker = mark ? tasks.resolve(mark.task) : undefined;
  if (!mark || !blocker || record.deviceId || !record.worktreeDir) return undefined;
  if (blocker.status !== "done" && blocker.status !== "dropped") return undefined;
  const held = await holds(record.worktreeDir, mark.head);
  if (held === null) return undefined;
  if (!held) {
    tasks.placement.setStackedOn(record.id, null);
    return undefined;
  }
  const key = blocker.key || blocker.id;
  // i18n-exempt: a tool refusal served to the crewmate
  return TaskGraph.workMerged(blocker)
    ? `Your branch still carries ${key}'s reviewed version ${mark.head}, and ${key} has merged. Rebase your own commits onto the default branch first (git fetch origin, then git rebase --onto origin/<default branch> ${mark.head}), push, and call this again.`
    : `Your branch still carries ${key}'s reviewed version ${mark.head}, and ${key} closed without merging. Rebase your own commits onto the default branch without it (git fetch origin, then git rebase --onto origin/<default branch> ${mark.head}), or restart from the default branch, then call this again.`;
}
