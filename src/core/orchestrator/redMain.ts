import { randomUUID } from "node:crypto";
import { forgeOf } from "@shared/forge";
import { deliveryFor } from "@shared/repos";
import { shortTaskTitle } from "@shared/taskTitle";
import type { Forge, ForgeRepo } from "../forge";
import type { TaskRecord } from "../storage/taskRecords";
import type { TaskService } from "../tasks/taskService";
import type { RepoRegistry } from "../workspace/repoRegistry";
import { renderFollowupBrief } from "./intentBrief";
import type { TypedWake } from "./wakes";

/**
 * The red-main rule (docs/forge.md, "A red main"): a project whose own CI
 * publishes its main branch's state in an issue titled `MAIN_STATE=red` or
 * `MAIN_STATE=green` holds its tasks' pushes while main is red, keeps one
 * fix task per failing test, and lets the held tasks update in waves once
 * main is green, so they do not all push in the same minutes.
 */

/** The setting that turns the rule off (`settings.setFlag`), read at each use. */
export const RED_MAIN_OFF_FLAG = "red-main-off";

/**
 * The projects that publish their main's state, and the issue that holds it.
 * shortcut: one fixed project; make it a project setting when a second one publishes its state.
 */
export const MAIN_STATE_ISSUES: readonly {
  host: string;
  owner: string;
  name: string;
  issue: number;
}[] = [{ host: "github.com", owner: "aerolot-ai", name: "aerocrm", issue: 1582 }];

/** At most one read of a project's state issue in this time. */
export const MAIN_STATE_READ_MS = 60_000;
/** Held tasks released to update at once, once main is green. */
export const RELEASE_WAVE = 5;
/** A released task that has not opened or updated its change by then frees its place in the wave. */
export const RELEASE_TURN_MS = 10 * 60_000;

export type MainState = { state: "red" | "green" | "unknown"; failing: string[] };

/** The state an issue's title says, and the test files its body lists as failing. */
export function parseMainState(issue: { title?: unknown; body?: unknown }): MainState {
  const title = typeof issue.title === "string" ? issue.title.trim() : "";
  const state =
    title === "MAIN_STATE=red" ? "red" : title === "MAIN_STATE=green" ? "green" : "unknown";
  const body = typeof issue.body === "string" ? issue.body : "";
  const failing = [
    ...new Set(
      [...body.matchAll(/^\s*- failing: (\S.*?)\s*$/gm)]
        .map((match) => match[1] as string)
        .filter((test) => test !== "unknown"),
    ),
  ];
  return { state, failing };
}

export type RedMainOptions = {
  tasks: Pick<TaskService, "get" | "listActive" | "fileFollowup">;
  repos: Pick<RepoRegistry, "get">;
  forgeFor: (repo: ForgeRepo | undefined, fallbackDir?: string) => Forge;
  /** The off setting (`RED_MAIN_OFF_FLAG`). */
  off: () => boolean;
  steer: (taskId: string, wake: TypedWake) => void;
  now: () => number;
};

export class RedMain {
  private readonly reads = new Map<string, { at: number; state: Promise<MainState> }>();
  // shortcut: holds live in memory, so a restart lets held tasks push again; persist when restarts during a red main matter.
  private readonly held = new Map<string, { repoId: string; at: number }>();
  private readonly released = new Map<string, { repoId: string; at: number }>();

  constructor(private readonly options: RedMainOptions) {}

  /** The issue that holds the project's main state, when the rule watches it. */
  private issueOf(repoId: string | null | undefined): number | undefined {
    if (!repoId || this.options.off()) return undefined;
    const origin = forgeOf(this.options.repos.get(repoId)?.origin);
    return MAIN_STATE_ISSUES.find(
      (entry) =>
        entry.host === origin.host &&
        entry.owner === origin.owner?.toLowerCase() &&
        entry.name === origin.name?.toLowerCase(),
    )?.issue;
  }

  /** The project's main state, read at most once a minute; a failed read is `unknown`. */
  async state(repoId: string): Promise<MainState> {
    const issue = this.issueOf(repoId);
    if (issue === undefined) return { state: "unknown", failing: [] };
    const now = this.options.now();
    const kept = this.reads.get(repoId);
    if (kept && now - kept.at < MAIN_STATE_READ_MS) return kept.state;
    const state = this.read(repoId, issue);
    this.reads.set(repoId, { at: now, state });
    return state;
  }

  private async read(repoId: string, issue: number): Promise<MainState> {
    const repo = this.options.repos.get(repoId);
    const origin = forgeOf(repo?.origin);
    const api = this.options.forgeFor(repo, repo?.path).api;
    if (!api || !origin.owner || !origin.name) return { state: "unknown", failing: [] };
    try {
      const answer = await api.call("GET", `/repos/${origin.owner}/${origin.name}/issues/${issue}`);
      if (answer.status !== 200) return { state: "unknown", failing: [] };
      return parseMainState(JSON.parse(answer.body) as { title?: unknown; body?: unknown });
    } catch (caught) {
      console.warn("[red-main] main state not read:", caught);
      return { state: "unknown", failing: [] };
    }
  }

  /**
   * What open_change answers instead of going on: on a red main, every task
   * but a failing test's fix task is held; once main is green, a held task
   * waits for its turn in a wave. Undefined when the change may go on.
   */
  async refusal(
    record: Pick<TaskRecord, "id" | "repoId" | "testPath">,
  ): Promise<string | undefined> {
    if (this.issueOf(record.repoId) === undefined || !record.repoId) return undefined;
    const main = await this.state(record.repoId);
    if (main.state === "red") {
      if (record.testPath && main.failing.includes(record.testPath)) return undefined;
      this.released.delete(record.id);
      if (!this.held.has(record.id))
        this.held.set(record.id, { repoId: record.repoId, at: this.options.now() });
      // i18n-exempt: a tool refusal served to the crewmate
      return `Held: this project's main branch is red, so no task branch pushes now. Do not push, and do not fix main's failure in your branch: one fix task per failing test owns it. The host tells you when main is green and it is your turn to update; call open_change then.`;
    }
    if (this.held.has(record.id))
      // i18n-exempt: a tool refusal served to the crewmate
      return `Held: main is green again, and held branches update ${RELEASE_WAVE} at a time. Do not push yet; the host tells you when it is your turn.`;
    // Its turn is spent: the wave has room for the next held task.
    this.released.delete(record.id);
    return undefined;
  }

  /** The tick: hold and tell on a red main, file its fix tasks, release a wave on a green one. */
  async sweep(): Promise<void> {
    if (this.options.off()) {
      this.held.clear();
      this.released.clear();
      return;
    }
    const active = this.options.tasks
      .listActive()
      .filter((record) => record.kind === "work" && this.issueOf(record.repoId) !== undefined);
    const live = new Set(active.map((record) => record.id));
    for (const map of [this.held, this.released])
      for (const id of map.keys()) if (!live.has(id)) map.delete(id);
    const repoIds = new Set([
      ...active.map((record) => record.repoId as string),
      ...[...this.held.values()].map((entry) => entry.repoId),
    ]);
    for (const repoId of repoIds) {
      const main = await this.state(repoId);
      const own = active.filter((record) => record.repoId === repoId);
      if (main.state === "red") this.hold(repoId, own, main.failing);
      else this.release(repoId);
    }
  }

  private hold(repoId: string, own: readonly TaskRecord[], failing: readonly string[]): void {
    const feature = own.filter((record) => !record.testPath || !failing.includes(record.testPath));
    const origin = feature[0];
    if (origin) for (const test of failing) this.fileFix(origin, test);
    const now = this.options.now();
    for (const record of feature) {
      this.released.delete(record.id);
      if (this.held.has(record.id)) continue;
      this.held.set(record.id, { repoId, at: now });
      this.options.steer(record.id, {
        facts: { kind: "red-main", state: "held", failing: [...failing] },
      });
    }
  }

  /** One fix task per failing test: `fileFollowup` finds an open one by its test path first. */
  private fileFix(origin: TaskRecord, test: string): void {
    const repo = origin.repoId ? this.options.repos.get(origin.repoId) : undefined;
    // i18n-exempt: a task the host files for the crew; its words stay English
    const goal = `${test} passes on the default branch again.`;
    // i18n-exempt: a task the host files for the crew; its words stay English
    const why = `The default branch is red: ${test} fails there, and every task branch of the project is held until it passes.`;
    this.options.tasks.fileFollowup({
      id: randomUUID().slice(0, 8),
      originId: origin.id,
      // i18n-exempt: a task title the host files; its words stay English
      title: shortTaskTitle(`Fix main: ${test}`),
      goal,
      why,
      prompt: renderFollowupBrief(
        // i18n-exempt: the brief served to the fix task's crewmate stays English
        { goal, why, filedBy: "the host", originTitle: origin.title, originKey: origin.key },
        deliveryFor({ repo: repo?.delivery }).delivery,
      ),
      actor: "supervisor",
      testFailure: true,
      testPath: test,
    });
  }

  private release(repoId: string): void {
    const now = this.options.now();
    let turns = 0;
    for (const [id, entry] of this.released) {
      if (entry.repoId !== repoId) continue;
      if (now - entry.at >= RELEASE_TURN_MS) this.released.delete(id);
      else turns += 1;
    }
    const waiting = [...this.held]
      .filter(([, entry]) => entry.repoId === repoId)
      .sort(([, a], [, b]) => a.at - b.at);
    for (const [id] of waiting.slice(0, Math.max(0, RELEASE_WAVE - turns))) {
      this.held.delete(id);
      this.released.set(id, { repoId, at: now });
      this.options.steer(id, { facts: { kind: "red-main", state: "released", failing: [] } });
    }
  }
}
