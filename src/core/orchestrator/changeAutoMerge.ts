import type { Forge, ForgeChange } from "../forge";
import { type ChangeContext, numberLabel } from "./changeContext";
import type { ChangeMerge } from "./changeMerge";

/** The pull request an auto-merge request is about, as a kept approval or a merge card names it. */
export type AutoMergeTarget = {
  prNumber: number;
  branch: string;
  /** The repository the approval pinned; absent for the task's own project. */
  place?: { host: string; owner: string; name: string };
  /** The version the request is held to; a pull request at another version gets none. */
  head?: string;
};

// i18n-exempt: the reasons a timeline note gives for a take-back, English-only like the approval's notes
const MOVED = "the pull request moved to another version";
// i18n-exempt: as above
const NOT_ALLOWED = "the app no longer merges it on its own";

/**
 * GitHub's own auto-merge (docs/forge.md, "Auto-merge"): the host squash-merges
 * a pull request the moment its required checks pass, so a merge the app
 * allowed no longer waits for a tick or a turn. The kept merge approval stays
 * the fallback: it merges the change itself whenever the host did not take
 * the request, and it reads a merge the host made as any merge outside the
 * app. Nothing here throws or holds a merge: a refusal is a note on the task.
 *
 * GitHub merges at whatever version it finds, so each request is remembered
 * (`asked`) and taken back when the permission it came from ends: a hold, a
 * guidance, an interruption, a close, the app no longer merging on its own
 * (`guard`), or a read of the pull request at another version (`observe`).
 * A request made before a restart is not remembered.
 *
 * Calls on one pull request run in the order they were made, so a request
 * taken back and asked again never cross.
 */
export class ChangeAutoMerge {
  private readonly lines = new Map<string, Promise<unknown>>();
  /**
   * The requests GitHub holds, by pull request, with the version each was made
   * at. A repeat at that version is skipped: each ask reads the pull request and
   * the project's merge ways over REST, and a card under autonomy asks twice
   * (at open, then at the approval).
   */
  private readonly asked = new Map<
    string,
    { taskId: string; target: AutoMergeTarget; head: string }
  >();
  private permits: ((taskId: string) => boolean) | undefined;

  constructor(
    private readonly context: ChangeContext,
    private readonly merges: ChangeMerge,
  ) {}

  /**
   * Ask the host to merge the pull request once its checks pass, at the
   * version named. The words of the squash commit are the saved story's,
   * the same the app's own merge sends.
   */
  enable(taskId: string, target: AutoMergeTarget): Promise<void> {
    return this.inOrder(taskId, target, async (key) => {
      const prior = this.asked.get(key);
      if (prior && target.head !== undefined) {
        if (prior.head === target.head) return;
        await this.release(taskId, key, prior.target, MOVED);
      }
      const forge = this.merges.pullForge(taskId, target.prNumber, target.place);
      if (!forge?.autoMerge) return;
      const label = numberLabel(forge, target.prNumber);
      // i18n-exempt: a timeline note, English-only like the kept approval's other notes
      const place = forge.place ?? "the project's host";
      try {
        const change = await this.changeOf(taskId, forge, target);
        if (!change) return;
        // A project that allows no squash gets the app's own merge, which takes the way it allows.
        const ways = await forge.mergeWays?.();
        if (!ways?.squash) {
          this.note(
            taskId,
            // i18n-exempt: a timeline note, English-only like the kept approval's other notes
            `${place} allows no squash merge for ${label}, so no auto-merge was requested for it.`,
          );
          return;
        }
        const story = await this.context.options.presentations?.assertPublished(
          taskId,
          change,
          forge,
        );
        const outcome = await forge.autoMerge(story ?? change, change.headSha);
        this.asked.set(key, { taskId, target, head: change.headSha });
        if (outcome === "enabled")
          this.note(
            taskId,
            // i18n-exempt: a timeline note, English-only like the kept approval's other notes
            `Asked ${place} to merge ${label} by itself once its checks pass (auto-merge, squash) at ${change.headSha}.`,
          );
      } catch (caught) {
        this.note(
          taskId,
          // i18n-exempt: a timeline note, English-only like the kept approval's other notes
          `${place} took no auto-merge request for ${label}: ${caught instanceof Error ? caught.message : String(caught)}. The app's own merge, where one is approved, goes ahead as before.`,
        );
      }
    });
  }

  /** Take the request back: the merge it asked for is no longer allowed or covers another version. */
  cancel(taskId: string, target: AutoMergeTarget, why?: string): Promise<void> {
    return this.inOrder(taskId, target, (key) => this.release(taskId, key, target, why));
  }

  /** Take back every request the task holds: its merge is held, or it is closed. */
  async cancelAll(taskId: string, why?: string): Promise<void> {
    const held = [...this.asked.values()].filter((asked) => asked.taskId === taskId);
    await Promise.all(held.map((asked) => this.cancel(taskId, asked.target, why)));
  }

  /** The predicate that says whether the app may still merge a task on its own; asked on each `observe`. */
  guard(permits: (taskId: string) => boolean): void {
    this.permits = permits;
  }

  /**
   * A read of the task's pull request: a request whose permission ended, or whose
   * pull request now reads at another version than it was made at, is taken back.
   */
  observe(taskId: string, seen: { number?: number; headSha: string }): void {
    for (const asked of [...this.asked.values()]) {
      if (asked.taskId !== taskId) continue;
      const why =
        this.permits?.(taskId) === false
          ? NOT_ALLOWED
          : asked.target.prNumber === seen.number && asked.head !== seen.headSha
            ? MOVED
            : undefined;
      if (why) void this.cancel(taskId, asked.target, why);
    }
  }

  private async release(
    taskId: string,
    key: string,
    target: AutoMergeTarget,
    why?: string,
  ): Promise<void> {
    this.asked.delete(key);
    const forge = this.merges.pullForge(taskId, target.prNumber, target.place);
    if (!forge?.cancelAutoMerge) return;
    const label = numberLabel(forge, target.prNumber);
    // i18n-exempt: a timeline note, English-only like the kept approval's other notes
    const place = forge.place ?? "the project's host";
    try {
      if (await forge.cancelAutoMerge(target.prNumber))
        this.note(
          taskId,
          // i18n-exempt: a timeline note, English-only like the kept approval's other notes
          `Took back the auto-merge request on ${label}${why ? ` (${why})` : ""}: ${place} no longer merges it by itself.`,
        );
    } catch (caught) {
      this.note(
        taskId,
        // i18n-exempt: a timeline note, English-only like the kept approval's other notes
        `Could not take back the auto-merge request on ${label}: ${caught instanceof Error ? caught.message : String(caught)}. Check ${place}.`,
      );
    }
  }

  private async changeOf(
    taskId: string,
    forge: Forge,
    target: AutoMergeTarget,
  ): Promise<ForgeChange | undefined> {
    const change = await forge.changeFor(target.branch);
    if (!change || change.number !== target.prNumber) return undefined;
    if (target.head !== undefined && change.headSha !== target.head) {
      this.note(
        taskId,
        // i18n-exempt: a timeline note, English-only like the kept approval's other notes
        `The branch moved past the version approved for ${numberLabel(forge, target.prNumber)}, so no auto-merge was requested for it.`,
      );
      return undefined;
    }
    return change;
  }

  private inOrder(
    taskId: string,
    target: AutoMergeTarget,
    run: (key: string) => Promise<void>,
  ): Promise<void> {
    const key = `${taskId}:${target.place ? `${target.place.host}/${target.place.owner}/${target.place.name}` : ""}#${target.prNumber}`;
    const done = (this.lines.get(key) ?? Promise.resolve())
      .then(
        () => run(key),
        () => run(key),
      )
      .finally(() => {
        if (this.lines.get(key) === done) this.lines.delete(key);
      });
    this.lines.set(key, done);
    return done;
  }

  private note(taskId: string, text: string): void {
    this.context.options.tasks.note(taskId, text, { news: false, feed: false });
  }
}
