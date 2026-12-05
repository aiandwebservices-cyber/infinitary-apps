import { isRedCheckState } from "../forge";
import type { CiFailureRecord, TaskRecord } from "../storage/taskRecords";
import type { TaskService } from "../tasks/taskService";
import type { WatchedCheck } from "./checkWatch";
import { type CheckFailure, sharedTests } from "./ciFailure";
import type { TypedWake } from "./wakes";

/**
 * Where a red check's failure goes (docs/forge.md, "A failed check's own
 * log"). The host reads a failed job's log once and puts the failing test
 * files and the first error lines in the wake that names the red check, so
 * the change's own crewmate starts from them. It also holds three typed
 * facts about the failing test, and nothing it has to judge:
 *
 * - **A main break**: the test is red on the default branch's newest run, or
 *   on another open change at its current version. It is no change's fault, so
 *   the failure counts against none of them: each crewmate is told, and the
 *   first mate hears once and starts one task to fix main.
 * - **A repeat**: the same test is red on a second version of one change, after
 *   the crewmate pushed a fix. The fix loop stops: the crewmate is told to
 *   push no more fixes and put one note to the captain, and the host sends
 *   no further failure wake for that test on that change.
 * - Neither: an ordinary failure, with its test files and error lines.
 */

/** Kept per change: its newest failures, so a repeat is known without another read. */
const FAILURES_KEPT = 12;

export type FailureFact = Pick<CheckFailure, "check" | "tests" | "lines">;

/** What a check-watch wake adds when its red checks' logs were read. */
export type FailureRoute = {
  failures: FailureFact[];
  /** Tests that also fail on main or on another open change: no fault of this change. */
  mainBreak?: { tests: string[]; main: boolean; changes: string[] };
  /** Tests that failed on a second version of this change: its fix loop stops. */
  stopped?: { tests: string[] };
  /** The change's crewmate was already told to stop for this version: no wake goes out. */
  quiet?: true;
};

export type FailureRouterHost = {
  tasks: Pick<TaskService, "get" | "listLive" | "delivery">;
  /** A red check's failure from its job log; nothing when it cannot be told. */
  readFailure(taskId: string, check: WatchedCheck): Promise<CheckFailure | undefined>;
  /** The default branch's newest run of the check when it is red: what its log named. */
  readMainFailure(
    taskId: string,
    check: string,
  ): Promise<{ sha: string; failure?: CheckFailure } | undefined>;
  /** Whether a wake named `once` was already queued for the task: a once-steer never sends twice. */
  woken(taskId: string, once: string): boolean;
  /** A crewmate's lane, ending its idle episode as any wake does. */
  steer(taskId: string, wake: TypedWake): Promise<unknown>;
  /** The first mate's queue; the wake's own name dedupes it across every change. */
  notifyFirstmate(wake: TypedWake): void;
  now(): number;
};

export class FailureRouter {
  constructor(private readonly host: FailureRouterHost) {}

  /**
   * Read and judge the red checks of a change at `head`. Nothing when no red
   * check's log could be read: the wake then goes as it did before.
   */
  async route(
    taskId: string,
    head: string,
    checks: readonly WatchedCheck[],
  ): Promise<FailureRoute | undefined> {
    const red = checks.filter(
      (check) =>
        !check.manual && isRedCheckState(check.state as Parameters<typeof isRedCheckState>[0]),
    );
    if (red.length === 0) return undefined;
    // Each red check's failure: the one kept for this version, else its log's.
    const read = new Map<string, CheckFailure>();
    const testsOf = new Map<string, readonly string[]>();
    for (const check of red) {
      const kept = this.kept(taskId).find(
        (entry) => entry.head === head && entry.check === check.name,
      );
      if (kept) {
        testsOf.set(check.name, kept.tests);
        continue;
      }
      try {
        const failure = await this.host.readFailure(taskId, check);
        if (!failure) continue;
        read.set(check.name, failure);
        testsOf.set(check.name, failure.tests);
      } catch (caught) {
        console.warn("[crew] could not read a failed check's log:", caught);
      }
    }
    // The default branch's run of each check that named tests: its log is the one more read a main break costs.
    const mainTests = new Set<string>();
    for (const [check, tests] of testsOf) {
      if (tests.length === 0) continue;
      try {
        for (const test of (await this.host.readMainFailure(taskId, check))?.failure?.tests ?? [])
          mainTests.add(test);
      } catch (caught) {
        console.warn("[crew] could not read the default branch's run of a failed check:", caught);
      }
    }
    return this.judge(taskId, head, red, read, mainTests);
  }

  /** Everything from here to the return runs without waiting: the records it reads are the ones it writes. */
  private judge(
    taskId: string,
    head: string,
    red: readonly WatchedCheck[],
    read: ReadonlyMap<string, CheckFailure>,
    mainTests: ReadonlySet<string>,
  ): FailureRoute | undefined {
    const record = this.host.tasks.get(taskId);
    if (!record) return undefined;
    let entries = this.kept(taskId);
    for (const [check, failure] of read) {
      if (entries.some((entry) => entry.head === head && entry.check === check)) continue;
      entries = [
        ...entries,
        { head, check, tests: failure.tests, lines: failure.lines, at: this.host.now() },
      ];
    }
    const mine = entries.filter(
      (entry) => entry.head === head && red.some((check) => check.name === entry.check),
    );
    if (mine.length === 0) return undefined;
    const failures: FailureFact[] = mine.map(({ check, tests, lines }) => ({
      check,
      tests,
      lines,
    }));
    const own = [...new Set(mine.flatMap((entry) => entry.tests))];
    const route: FailureRoute = { failures };
    if (own.length === 0) {
      this.save(taskId, entries);
      return route;
    }
    // Told to stop at this version already: the wake that did it is the only one.
    if (mine.some((entry) => entry.stopped)) {
      this.save(taskId, entries);
      return { ...route, quiet: true };
    }
    const others = this.otherChanges(record);
    const sharedWithOthers = own.filter((test) =>
      others.some((other) => other.tests.includes(test)),
    );
    const shared = own.filter((test) => mainTests.has(test) || sharedWithOthers.includes(test));
    const changes = others
      .filter((other) => shared.some((test) => other.tests.includes(test)))
      .map((other) => other.label);
    if (shared.length > 0) {
      entries = entries.map((entry) =>
        entry.head === head && entry.tests.some((test) => shared.includes(test))
          ? { ...entry, main: true as const }
          : entry,
      );
      route.mainBreak = {
        tests: shared,
        main: shared.some((test) => mainTests.has(test)),
        changes,
      };
    }
    // A repeat is a test no break explains that an earlier version of this change also failed.
    const repeated = own.filter(
      (test) =>
        !shared.includes(test) &&
        entries.some((entry) => entry.head !== head && !entry.main && entry.tests.includes(test)),
    );
    if (repeated.length > 0) {
      const earlier = entries.some(
        (entry) =>
          entry.head !== head &&
          entry.stopped &&
          repeated.some((test) => entry.tests.includes(test)),
      );
      entries = entries.map((entry) =>
        entry.head === head && entry.tests.some((test) => repeated.includes(test))
          ? { ...entry, stopped: true as const }
          : entry,
      );
      route.stopped = { tests: repeated };
      // A change already stopped on this test hears nothing more about it.
      if (earlier && !route.mainBreak) route.quiet = true;
    }
    this.save(taskId, entries);
    if (route.mainBreak) this.breakFound(record, route.mainBreak.tests, route.mainBreak.main, red);
    return route;
  }

  /** One wake to the first mate and one to each other change's crewmate, each once per set of tests. */
  private breakFound(
    record: TaskRecord,
    tests: readonly string[],
    main: boolean,
    red: readonly WatchedCheck[],
  ): void {
    const others = this.otherChanges(record).filter((other) =>
      tests.some((test) => other.tests.includes(test)),
    );
    const key = [...tests].sort().join("|");
    const checks = [...new Set(red.map((check) => check.name))];
    const label = changeLabel(record);
    const affected = [
      { key: record.key || record.id, title: record.title, change: label },
      ...others.map((other) => ({ key: other.key, title: other.title, change: other.label })),
    ];
    this.host.notifyFirstmate({
      facts: {
        kind: "main-break",
        lane: "firstmate",
        tests: [...tests],
        checks,
        main,
        changes: affected,
      },
      // A change that joins the break widens the one task's reach, so the set of changes names it too.
      once: `main-break:${record.repoId ?? ""}:${key}:${affected
        .map((change) => change.key)
        .sort()
        .join("|")}`,
    });
    for (const other of others) {
      const shared = sharedTests([...tests], other.tests);
      this.save(
        other.id,
        this.kept(other.id).map((entry) =>
          entry.head === other.head && entry.tests.some((test) => shared.includes(test))
            ? { ...entry, main: true as const }
            : entry,
        ),
      );
      const wake: TypedWake = {
        facts: {
          kind: "main-break",
          lane: "crewmate",
          tests: shared,
          checks,
          main,
          changes: affected.filter((change) => change.key !== other.key),
        },
        once: `main-break:${key}:${other.id}`,
      };
      if (wake.once && this.host.woken(other.id, wake.once)) continue;
      void this.host.steer(other.id, wake).catch((caught: unknown) => {
        console.warn("[crew] a main break's wake was not delivered:", caught);
      });
    }
  }

  private kept(taskId: string): CiFailureRecord[] {
    return this.host.tasks.get(taskId)?.delivery?.ciFailures ?? [];
  }

  private save(taskId: string, entries: readonly CiFailureRecord[]): void {
    const next = [...entries].sort((a, b) => a.at - b.at).slice(-FAILURES_KEPT);
    if (JSON.stringify(next) === JSON.stringify(this.kept(taskId))) return;
    this.host.tasks.delivery.recordChangeEvidence(taskId, { ciFailures: next });
  }

  /**
   * The project's other open changes whose newest read is red at the version
   * they stand at now: a change that moved on since is not red.
   */
  private otherChanges(record: TaskRecord) {
    if (!record.repoId) return [];
    return this.host.tasks
      .listLive()
      .filter(
        (other) =>
          other.id !== record.id &&
          other.repoId === record.repoId &&
          other.kind === "work" &&
          other.delivery?.prNumber !== undefined &&
          other.delivery.headSha !== undefined,
      )
      .map((other) => {
        const head = other.delivery?.headSha as string;
        const standing = (other.delivery?.ciFailures ?? []).filter((entry) => entry.head === head);
        return {
          id: other.id,
          key: other.key || other.id,
          title: other.title,
          label: changeLabel(other),
          head,
          tests: [...new Set(standing.flatMap((entry) => entry.tests))],
        };
      })
      .filter((other) => other.tests.length > 0);
  }
}

function changeLabel(record: TaskRecord): string {
  const number = record.delivery?.prNumber;
  return number !== undefined ? `PR #${number}` : record.key || record.id;
}
