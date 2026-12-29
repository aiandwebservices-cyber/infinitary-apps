import { hostPlatform } from "../platform";
import { neverATasks } from "./groupOwners";
import type { Held } from "./loadRunCalls";
import type { ProcessReading } from "./processResources";
import { windowsJobs } from "./windowsProcesses";

/**
 * Signal zero observes existence only. It never kills, pauses or changes scheduling.
 * Group 1 is never asked about: `kill(-1, 0)` walks every process on the computer, which
 * held the app's main thread for up to 15 s on a busy Mac, every 2 seconds.
 * Windows has no process groups: there the group is the job the app made, and
 * it exists while a program is in it.
 */
export function loadGroupExists(group: number): boolean {
  if (neverATasks(group)) return false;
  if (hostPlatform() === "win32") return windowsJobs.exists(group);
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The Windows jobs a heavy run's group is (`WindowsJobs`). */
export type LoadJobs = {
  lead: (pid: number, started: string) => string | undefined;
  adopt: (pid: number, started: string) => boolean;
  /** Ends the programs in the job kept under `pid`: all but its leader, or every one. */
  stop?: (pid: number, leaderToo: boolean) => boolean;
};

/**
 * A cancel's signal to a run's whole group. Windows has no signals: a
 * termination ends every program in the run's job but its leader, the
 * wrapper. A running run's wrapper then exits with the status it read for its
 * program, which Git Bash reads as 0 for one of its own programs, and its
 * outer wrapper learns the cancel from the line's peak answer; a waiting one
 * asks the line again and ends on the cancel's refusal, or with the status of
 * the request it was making. Git Bash started that wrapper from a stand-in
 * program outside the job, which reports a wrapper ended from outside as
 * exiting 0, so ending it at once would leave the outer wrapper reading a
 * waiting run's end as a success. A kill ends the whole job, wrapper included.
 * It refuses group 1 and below whoever asks: that signal reaches every program
 * of this user, or the app's own group (`neverATasks`).
 */
export function stopLoadGroup(
  jobs: LoadJobs | undefined,
  kill: (pid: number, signal: "SIGTERM" | "SIGKILL") => unknown = (pid, signal) =>
    process.kill(pid, signal),
): (group: number, signal: "SIGTERM" | "SIGKILL") => void {
  return (group, signal) => {
    if (neverATasks(group))
      throw new Error(`Process group ${group} is no run's, so it takes no signal.`);
    if (hostPlatform() === "win32") {
      jobs?.stop?.(group, signal === "SIGKILL");
      return;
    }
    try {
      kill(-group, signal);
    } catch (error) {
      // The group ended between the identity check and the signal.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
}

export type OutsideOptions = {
  /** The run's leader birth stamp: when `group` now carries another birth, stop following it. */
  started?: string;
  /** False once the run's group has already ended, so a reused group number is never followed. */
  groupLives?: boolean;
  /** Process numbers whose subtrees stay untouched (such as shared virtual machines or runtimes). */
  skip?: ReadonlySet<number>;
};

/**
 * The living programs a run started that are no longer in its group: every
 * program below one of the group's (while the group still lives with its saved
 * birth), or below one of `known`, those an earlier reading found, as long as
 * the table still lists it with the same birth. `others` are the groups other
 * tasks' runs or the app lead, and `options.skip` are shared runtimes: such
 * programs and everything below them take no signal. On Windows every program
 * a run starts stays in its job.
 */
export function startedOutside(
  group: number,
  rows: readonly ProcessReading[],
  others: ReadonlySet<number>,
  known: readonly ProcessReading[] = [],
  options: OutsideOptions = {},
): ProcessReading[] {
  if (hostPlatform() === "win32") return [];
  const skip = options.skip;
  const leader = rows.find((row) => row.pid === group);
  const followGroup =
    options.groupLives !== false &&
    !neverATasks(group, others) &&
    (!options.started || !leader || leader.started === options.started);
  const below = new Map<number, ProcessReading[]>();
  for (const row of rows) {
    const children = below.get(row.parent);
    if (children) children.push(row);
    else below.set(row.parent, [row]);
  }
  // Exclude entire protected/skipped subtrees before seeding so a descendant already
  // carried in `known` cannot be re-seeded independently, in any row order.
  // Shared runtimes (`skip`) protect their whole subtree across group boundaries,
  // including a child still in the run's original group. `others` skips active
  // run-group members so a parent group outside the run does not block the run
  // itself, and a reused run group is blocked individually rather than walking
  // into an already-known older child whose parent field matches the number.
  const skipBlocked = new Set<number>();
  const skipQueue: number[] = [];
  const otherBlocked = new Set<number>();
  const otherQueue: number[] = [];
  const reusedGroupBlocked = new Set<number>();
  for (const row of rows) {
    if (skip?.has(row.pid)) {
      if (!skipBlocked.has(row.pid)) {
        skipBlocked.add(row.pid);
        skipQueue.push(row.pid);
      }
    } else if (others.has(row.group)) {
      if (!otherBlocked.has(row.pid)) {
        otherBlocked.add(row.pid);
        otherQueue.push(row.pid);
      }
    } else if (!followGroup && row.group === group) {
      reusedGroupBlocked.add(row.pid);
    }
  }
  for (const pid of skipQueue) {
    for (const child of below.get(pid) ?? []) {
      if (skipBlocked.has(child.pid)) continue;
      skipBlocked.add(child.pid);
      skipQueue.push(child.pid);
    }
  }
  for (const pid of otherQueue) {
    for (const child of below.get(pid) ?? []) {
      if (otherBlocked.has(child.pid)) continue;
      if (followGroup && child.group === group && !skipBlocked.has(child.pid)) continue;
      otherBlocked.add(child.pid);
      otherQueue.push(child.pid);
    }
  }
  const isBlocked = (pid: number): boolean =>
    skipBlocked.has(pid) || otherBlocked.has(pid) || reusedGroupBlocked.has(pid);
  const births = new Map(known.map((row) => [row.pid, row.started]));
  const found = rows.filter(
    (row) =>
      !isBlocked(row.pid) &&
      ((followGroup && row.group === group) ||
        (!neverATasks(row.pid) &&
          !neverATasks(row.group, others) &&
          births.get(row.pid) === row.started)),
  );
  const seen = new Set(found.map((row) => row.pid));
  // The list grows while it is walked, so each found program's own children are walked too.
  for (const row of found)
    for (const child of below.get(row.pid) ?? []) {
      if (
        seen.has(child.pid) ||
        isBlocked(child.pid) ||
        neverATasks(child.pid) ||
        neverATasks(child.group, others)
      )
        continue;
      seen.add(child.pid);
      found.push(child);
    }
  return found.filter((row) => row.group !== group && row.exited !== true);
}

/**
 * A cancel's signal to one program outside the run's group; one that ended or
 * refuses it is told by the next reading. Refuses process 1 and below.
 */
export function stopOutside(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
  kill: (pid: number, signal: "SIGTERM" | "SIGKILL") => unknown = (target, sig) =>
    process.kill(target, sig),
): void {
  if (neverATasks(pid)) throw new Error(`Process ${pid} is no run's, so it takes no signal.`);
  try {
    kill(pid, signal);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

/**
 * A waiter only: the recorded caller ended, or the wrapper now has another
 * parent. A leader with no parent the system can name (Windows) keeps the
 * caller its wrapper named, and leaves when that program ends.
 */
export function callerGone(held: Held, byPid: Map<number, ProcessReading>): boolean {
  if (held.state !== "waiting" || !held.caller) return false;
  const leader = byPid.get(held.pid);
  if (!leader || leader.started !== held.started) return false;
  const caller = byPid.get(held.caller.pid);
  return (
    (leader.parent !== 0 && leader.parent !== held.caller.pid) ||
    !caller ||
    caller.started !== held.caller.started ||
    caller.exited === true
  );
}

/** The admitted program ran in the group leader; the group outliving it is leftovers. */
export function programExited(held: Held, byPid: Map<number, ProcessReading>): boolean {
  if (held.state !== "running") return false;
  const leader = byPid.get(held.pid);
  return (
    !leader ||
    leader.group !== held.pid ||
    leader.started !== held.started ||
    leader.exited === true
  );
}
