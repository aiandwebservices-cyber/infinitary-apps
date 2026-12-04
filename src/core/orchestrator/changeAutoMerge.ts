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

/**
 * GitHub's own auto-merge (docs/forge.md, "Auto-merge"): the host squash-merges
 * a pull request the moment its required checks pass, so a merge the app
 * allowed no longer waits for a tick or a turn. The kept merge approval stays
 * the fallback: it merges the change itself whenever the host did not take
 * the request, and it reads a merge the host made as any merge outside the
 * app. Nothing here throws or holds a merge: a refusal is a note on the task.
 *
 * Calls on one pull request run in the order they were made, so a request
 * ended by a superseded approval and asked again by the next one never
 * cross.
 */
export class ChangeAutoMerge {
  private readonly lines = new Map<string, Promise<unknown>>();
  /**
   * The version each pull request was last asked at. A repeat for it is
   * skipped: each ask reads the pull request and the project's merge ways over
   * REST, and a card under autonomy asks twice (at open, then at the approval).
   */
  private readonly asked = new Map<string, string>();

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
      if (target.head !== undefined && this.asked.get(key) === target.head) return;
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
        this.asked.set(key, change.headSha);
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
  cancel(taskId: string, target: AutoMergeTarget): Promise<void> {
    return this.inOrder(taskId, target, async (key) => {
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
            `Took back the auto-merge request on ${label}: ${place} no longer merges it by itself.`,
          );
      } catch (caught) {
        this.note(
          taskId,
          `Could not take back the auto-merge request on ${label}: ${caught instanceof Error ? caught.message : String(caught)}. Check ${place}.`,
        );
      }
    });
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
