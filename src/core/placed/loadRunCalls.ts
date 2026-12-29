import type { LoadDemand, LoadEnding } from "@shared/load";
import { loadDemandSchema } from "@shared/load";
import { RESOURCE_READ_TIMEOUT_MS } from "@shared/resourceReadTimeout";
import { z } from "zod";
import { hostPlatform } from "../platform";
import { appGroupsOf, type GroupOwners, NOT_SIGNALLED, neverATasks } from "./groupOwners";
import { startedOutside } from "./loadGroup";
import { macWrittenFiles, procWrittenFilesComplete } from "./openFiles";
import type { ProcessReading } from "./processResources";
import { readReceiptProcess } from "./processResources";
import { isRuntime, mayBeShared, type Writes } from "./sharedRuntimes";
import { isWindowsBirth } from "./windowsProcesses";
import { prefixesOf, under } from "./workingFolders";

export const heldSchema = z.object({
  id: z.string().uuid(),
  taskId: z.string().min(1),
  demand: loadDemandSchema,
  pid: z.number().int().positive(),
  started: z.string().min(1),
  state: z.enum(["waiting", "running"]),
  launch: z.object({ pid: z.number().int().positive(), started: z.string().min(1) }).optional(),
  /** The process that started the waiting wrapper; its end means nobody reads the run. */
  caller: z.object({ pid: z.number().int().positive(), started: z.string().min(1) }).optional(),
  /**
   * When the run joined the line, in milliseconds on this computer's wall clock.
   * Additive: a hold saved without it takes the time this code first reads it.
   */
  joined: z.number().int().nonnegative().optional(),
  admitted: z.number().int().nonnegative().optional(),
  /**
   * Its program was seen to end, or its task cancelled it, while the app ran: what is left of
   * its group may outlive the app, and an app restart that ends it keeps no place for the run.
   */
  over: z.literal(true).optional(),
  /**
   * The process table showed its group to be its task's when it joined (`taskOfProgram`).
   * Saved, since after a restart nothing the app keeps leads to a group that lived through it.
   */
  owned: z.literal(true).optional(),
  /** It holds room for a task's open container (`holdRoom`), so its group runs no command. */
  container: z.literal(true).optional(),
});
export type Held = z.infer<typeof heldSchema>;

/**
 * Whether a hold's group was shown to be its task's: as it joined, or, for one an app before
 * `owned` saved, by a launch its own wrapper sent. A Windows launch is no such proof: the line
 * takes it from the process table (`tableLaunch`), whoever's program the hold names. Without
 * `owners` nothing is judged. A hold not shown so keeps its reservation, but the app never
 * signals its group, not even to ask whether it exists, sends a quiet-run or over-ask notice
 * about it, or counts its programs as the task's.
 */
export function shownTheTasks(held: Held, owners: GroupOwners | undefined): boolean {
  if (!owners || held.owned) return true;
  return held.launch !== undefined && !isWindowsBirth(held.launch.started);
}

// i18n-exempt: refusals the crewmate's command reads, served to a model in English
export const CANCELLED_GONE = {
  waiting:
    "This task cancelled the run while it waited in line, so it left the line; its program never started.",
  running: "This task cancelled the run after its program started, so it left the line.",
} as const;

/**
 * How long a wrapper's peak request waits for the run's group to end, so the
 * figure it prints is the one the release entry writes. A group that outlives
 * its program's end, such as one whose program left a process running,
 * answers its peak so far once this passes.
 */
export const PEAK_WAIT_MS = 5_000;

export type LoadReceipt = { hold: string; pid: number; payload: number; started: string };
type Launch = NonNullable<Held["launch"]>;

/**
 * A Windows run's launch as one process table shows it, where no receipt
 * comes (docs/heavy-runs.md, "On Windows"): the earliest-born living program
 * in the run's job other than its living leader, born after `after`, on the
 * wall clock `bornMs` reads. The leader starts its program only once told
 * to, and each claim the line answers was born before its answer, so with
 * `after` the moment the line last told it to start, no answered claim counts.
 */
export function tableLaunch(
  held: Held,
  rows: readonly ProcessReading[],
  after: number,
): Launch | undefined {
  const leader = rows.find((row) => row.pid === held.pid);
  if (leader?.group !== held.pid || leader.started !== held.started || leader.exited === true)
    return undefined;
  let first: ProcessReading | undefined;
  for (const row of rows)
    if (
      row.group === held.pid &&
      row.pid !== held.pid &&
      row.exited !== true &&
      row.bornMs !== undefined &&
      row.bornMs > after &&
      (first?.bornMs === undefined || row.bornMs < first.bornMs)
    )
      first = row;
  return first && { pid: first.pid, started: first.started };
}
/** A shared virtual machine or container runtime left running when a run is cancelled. */
export type SharedLeftRunning = { pid: number; name: string };
/**
 * What a cancel did: the run's state when it was stopped, the last signal
 * the run's programs took (or none when its group had already ended), and any
 * shared virtual machine or container runtime left running.
 */
export type LoadCancel = {
  id: string;
  state: "waiting" | "running";
  signal: "TERM" | "KILL" | "none";
  shared?: SharedLeftRunning[];
};
/**
 * What a run's wrapper prints when its program ends: the declaration beside the
 * most memory its programs held together in any of the line's readings, absent
 * when no reading measured it (`peakFootprint` says which count it is). `ended` is false while processes of its group still run.
 * `cancelled` says its task's cancel ended the run while its program still ran: on
 * Windows the cancel ends that program with status 143, which Git Bash reads as 0
 * for one of its own programs, so the wrapper learns the cancel from here.
 */
export type LoadPeak = {
  id: string;
  demand: LoadDemand;
  peakBytes?: number;
  peakFootprint?: true;
  readings: number;
  ended: boolean;
  cancelled?: true;
};

/**
 * How long a cancelled run's group has to end after its termination signal
 * before it is killed, and how long the kill has to take.
 */
export const CANCEL_GRACE_MS = 5_000;
const CANCEL_KILL_MS = 2_000;
const CANCEL_POLL_MS = 100;
// i18n-exempt: the cancelled run's journal and release reason, never shown in the window
export const CANCELLED_WHY = "its task cancelled it";

/** A running hold's highest reading, whether it is a footprint, how many readings measured it, and those sorted. */
export type RunPeak = { bytes: number; footprint?: true; readings: number; reads: number[] };

/**
 * What the line's run calls (cancel, peak, receipt) read and change of it.
 * State arrives by reference or accessor so the line stays the one writer.
 */
export type LoadRunHost = {
  check: () => void;
  now: () => number;
  held: () => Held[];
  commit: (next: Held[], why?: string, keep?: boolean, ending?: LoadEnding) => void;
  /** Resolves once every change so far is on the disk; rejects when the disk refuses one. */
  landed: () => Promise<void>;
  processes: () => Promise<ProcessReading[] | null>;
  /** Optional full pass carrying Linux program names beside the process rows. */
  processPass?: () => Promise<{
    rows: ProcessReading[] | null;
    names?: ReadonlyMap<number, string>;
  }>;
  /** Reads base names for specific PIDs when the pass carries none (macOS). */
  processNames?: (pids: readonly number[]) => Promise<ReadonlyMap<number, string> | null>;
  /** The asking task's own folders (working copy and temp), for `mayBeShared`. */
  taskFolders?: (taskId: string) => readonly string[];
  /** Optional open-write check for a candidate runtime (tests); production reads `/proc` or `lsof`. */
  runtimeWrites?: (pid: number) => Promise<Writes>;
  /** Whether the line independently observed this hold's program end (`markProgramEnds`). */
  isProgramOver?: (id: string) => boolean;
  rowsFor: (pid: number) => Promise<ProcessReading[] | null>;
  /** Whether the hold's group still exists, as far as the line may ask (`LoadLine.groupLives`). */
  groupLives: (held: Held) => boolean;
  owners: GroupOwners | undefined;
  stopGroup: () => (group: number, signal: "SIGTERM" | "SIGKILL") => void;
  stopOutside: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  /** Holds their task is cancelling, each with whether its program still ran when the cancel read the table. */
  cancelling: Map<string, boolean>;
  /** Holds inside a provisional pre-signal cancel check, paused from admission until refusal or confirmation. */
  cancellingPending?: Set<string>;
  /** Re-runs admission when a provisional cancel refuses and releases a waiting hold. */
  admit?: () => void;
  left: Map<string, string>;
  peaks: Map<string, RunPeak>;
  verified: Map<string, number>;
  leftRuns: () => (LoadPeak & {
    taskId: string;
    caller?: { pid: number; started: string };
    until: number;
  })[];
};

export class LoadRunCalls {
  /** Holds currently inside a cancel attempt, preventing concurrent rollback/signal races. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly host: LoadRunHost) {}

  /**
   * Stops one of the task's own runs, waiting or running: its whole group, and
   * each program it started that left the group (`startedOutside`), takes a
   * termination signal, then a kill if it is still there after
   * `CANCEL_GRACE_MS`, and it leaves the line keeping no place. A hold of
   * another task reads exactly as one that does not exist, so a task learns
   * nothing about other tasks' runs and can never stop one. A group not shown
   * to be the task's takes no signal, and the hold stays as it was.
   */
  async cancel(taskId: string, hold: string): Promise<LoadCancel> {
    this.host.check();
    const find = () => this.host.held().find((held) => held.id === hold && held.taskId === taskId);
    const held = find();
    // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
    if (!held)
      throw new Error(
        `This task has no run ${hold} in this computer's line; nothing was stopped. Run infinitary-load-axi to list this task's runs.`,
      );
    const readTable = async (): Promise<{
      rows: ProcessReading[] | null;
      names?: ReadonlyMap<number, string>;
    }> => (this.host.processPass ? this.host.processPass() : { rows: await this.host.processes() });
    const rows = (await readTable()).rows;
    this.host.check();
    if (rows === null)
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      throw new Error(
        "This computer's process list could not be read, so the run's group could not be checked; nothing was stopped. Try again.",
      );
    if (
      neverATasks(held.pid, appGroupsOf(rows, this.host.owners)) ||
      !shownTheTasks(held, this.host.owners)
    )
      throw new Error(NOT_SIGNALLED);
    const sameGroup = (table: readonly ProcessReading[]) => {
      const top = table.find((row) => row.pid === held.pid);
      const groupMembers = table.filter((row) => row.group === held.pid);
      // The leader's birth is the group's identity: a reused number is another program's.
      // A group of exited processes alone has already ended (`noneLiving`, #1139).
      const alive =
        !(groupMembers.length && groupMembers.every((row) => row.exited === true)) &&
        (top
          ? top.started === held.started
          : groupMembers.length > 0 || this.host.groupLives(held));
      return { leader: top, alive };
    };
    const { leader, alive: same } = sameGroup(rows);
    const current = find();
    if (!current) throw new Error(`The run ${hold} has already ended; nothing was stopped.`);
    const state = current.state;
    let signal: LoadCancel["signal"] = "none";
    // The group leader is the supervisor, or on Windows the wrapper, that waits
    // for the program, so a living leader means the cancel ends a running program.
    const running =
      state === "running" && leader?.started === held.started && leader.exited !== true;
    const pending = this.host.cancellingPending ?? this.inFlight;
    if (pending.has(hold) || this.host.cancelling.has(hold))
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      throw new Error(`The run ${hold} is already being cancelled.`);
    pending.add(hold);
    const hadOver = current.over === true;
    const leftKey = `${held.pid}:${held.started}`;
    let confirmed = false;
    // Set terminal cancellation markers only once pre-signal safety checks pass, so a
    // pre-signal refusal never rejects a waiting wrapper in loadClaims or discards its place.
    const confirmCancel = (): void => {
      if (confirmed) return;
      confirmed = true;
      this.host.cancelling.set(hold, running);
      this.host.left.set(leftKey, CANCELLED_GONE[state]);
    };
    const restoreBeforeSignal = async (): Promise<void> => {
      if (confirmed) return;
      // Preserve an independent program-end update recorded by LoadLine.markProgramEnds.
      if (!hadOver && !this.host.isProgramOver?.(hold) && find()?.over) {
        try {
          this.host.commit(
            this.host.held().map((each) => {
              if (each.id !== hold) return each;
              const { over: _over, ...rest } = each;
              return rest;
            }),
          );
          await this.host.landed();
        } catch {
          // Best-effort restore when the disk is unavailable.
        }
      }
    };
    let survivors: ProcessReading[] = [];
    let leftShared: SharedLeftRunning[] = [];
    try {
      // Saved before the signal: the app may stop during the grace, and the next start
      // would otherwise read this run as ended by that stop.
      try {
        this.host.commit(
          this.host.held().map((each) => (each.id === hold ? { ...each, over: true } : each)),
        );
        await this.host.landed();
      } catch {
        // A line that cannot save, as on a full disk, must still let its task stop the run.
      }
      if (same) {
        // Re-read after the disk save: a busy disk can take seconds, during which a
        // process number from the earlier reading may have changed hands.
        const afterSave = await readTable();
        this.host.check();
        if (afterSave.rows === null) {
          await restoreBeforeSignal();
          // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
          throw new Error(
            "This computer's process list could not be read, so the run's group could not be checked; nothing was stopped. Try again.",
          );
        }
        if (neverATasks(held.pid, appGroupsOf(afterSave.rows, this.host.owners))) {
          await restoreBeforeSignal();
          throw new Error(NOT_SIGNALLED);
        }
        if (sameGroup(afterSave.rows).alive) {
          const isWindows = hostPlatform() === "win32";
          const stop = this.host.stopGroup();
          const groupState = { ended: false };
          type SharedEntry = { pid: number; started: string; name: string };
          const shared = new Map<string, SharedEntry>();
          // Protected identities keyed by pid:started (shared runtimes and every observed
          // descendant), mapped to their owning shared runtime so reparented children stay
          // excluded across passes without ever protecting recycled PIDs.
          const protectedOwner = new Map<string, SharedEntry>();
          let prefixes: string[] | undefined;
          let lastRows: ProcessReading[] | null = afterSave.rows;
          const folderPrefixes = async (): Promise<string[]> => {
            if (!prefixes) prefixes = await prefixesOf(this.host.taskFolders?.(taskId) ?? []);
            return prefixes;
          };
          // `scripts/load-supervisor.c` forwards signals directly to its payload PID even if
          // that payload left the group. A Mac launch receipt stores UTC birth time while ps
          // lists local time, so matching direct-child PID under the living supervisor covers
          // both Linux and Mac receipts; without a receipt any direct child could be the payload.
          const isDirectPayload = (row: ProcessReading): boolean =>
            held.launch
              ? row.pid === held.launch.pid &&
                (row.parent === held.pid || row.started === held.launch.started)
              : row.parent === held.pid;
          const mergeKnown = (
            prev: readonly ProcessReading[],
            extra: readonly ProcessReading[],
          ): ProcessReading[] => {
            const byKey = new Map<string, ProcessReading>();
            for (const row of prev) {
              const key = `${row.pid}:${row.started}`;
              if (!protectedOwner.has(key)) byKey.set(key, row);
            }
            for (const row of extra) {
              const key = `${row.pid}:${row.started}`;
              if (!protectedOwner.has(key)) byKey.set(key, row);
            }
            return [...byKey.values()];
          };
          const markProtectedSubtree = (rows: readonly ProcessReading[]): void => {
            if (protectedOwner.size === 0) return;
            const below = new Map<number, ProcessReading[]>();
            for (const row of rows) {
              const list = below.get(row.parent);
              if (list) list.push(row);
              else below.set(row.parent, [row]);
            }
            const queue: Array<{ row: ProcessReading; owner: SharedEntry }> = [];
            for (const row of rows) {
              const owner = protectedOwner.get(`${row.pid}:${row.started}`);
              if (owner) queue.push({ row, owner });
            }
            for (const item of queue) {
              for (const child of below.get(item.row.pid) ?? []) {
                const key = `${child.pid}:${child.started}`;
                if (protectedOwner.has(key)) continue;
                protectedOwner.set(key, item.owner);
                queue.push({ row: child, owner: item.owner });
              }
            }
          };
          const skipFor = (rows: readonly ProcessReading[]): ReadonlySet<number> => {
            const pids = new Set<number>();
            for (const row of rows) {
              if (protectedOwner.has(`${row.pid}:${row.started}`)) pids.add(row.pid);
            }
            return pids;
          };
          const findSharedSelfOrAncestor = (
            byPid: ReadonlyMap<number, ProcessReading>,
            pid: number,
          ): SharedEntry | undefined => {
            const seen = new Set<number>([pid]);
            let cur = byPid.get(pid);
            while (cur) {
              const hit = protectedOwner.get(`${cur.pid}:${cur.started}`);
              if (hit) return hit;
              if (seen.has(cur.parent)) break;
              seen.add(cur.parent);
              cur = byPid.get(cur.parent);
            }
            return undefined;
          };
          type Classified = {
            targets: ProcessReading[];
            signalable: ProcessReading[];
            readable: boolean;
            groupSafe: boolean;
            groupReadable: boolean;
            unsafeGroupShared: SharedLeftRunning[];
          };
          const classify = async (
            initialPass: { rows: ProcessReading[] | null; names?: ReadonlyMap<number, string> },
            known: readonly ProcessReading[],
          ): Promise<Classified> => {
            let pass = initialPass;
            let activeKnown = mergeKnown(known, []);
            const maxReverify = 3;
            for (let attempt = 0; attempt < maxReverify; attempt++) {
              if (!pass.rows)
                return {
                  targets: activeKnown,
                  signalable: [],
                  readable: false,
                  groupSafe: false,
                  groupReadable: false,
                  unsafeGroupShared: [],
                };
              lastRows = pass.rows;
              if (!groupState.ended && !this.groupStillLives(held, pass.rows))
                groupState.ended = true;
              markProtectedSubtree(pass.rows);
              activeKnown = mergeKnown(activeKnown, []);
              const opts = (rows: readonly ProcessReading[]) => ({
                started: held.started,
                groupLives: !groupState.ended,
                skip: skipFor(rows),
              });
              const others = this.protectedGroups(pass.rows, taskId);
              const candidates = startedOutside(
                held.pid,
                pass.rows,
                others,
                activeKnown,
                opts(pass.rows),
              );
              // Carry newly discovered outside identities through revalidation and unreadable retries.
              activeKnown = mergeKnown(activeKnown, candidates);
              const recipients = groupState.ended
                ? []
                : pass.rows.filter(
                    (row) =>
                      row.exited !== true &&
                      (row.group === held.pid || isDirectPayload(row)) &&
                      !protectedOwner.has(`${row.pid}:${row.started}`),
                  );
              const inspectByPid = new Map<number, ProcessReading>();
              for (const row of recipients) inspectByPid.set(row.pid, row);
              for (const row of candidates)
                if (!inspectByPid.has(row.pid)) inspectByPid.set(row.pid, row);
              const toInspect = [...inspectByPid.values()];
              const inspectRuntimes =
                !isWindows && (pass.names !== undefined || this.host.processNames !== undefined);
              let waited = false;
              let names: ReadonlyMap<number, string> | null | undefined = inspectRuntimes
                ? pass.names
                : undefined;
              if (
                inspectRuntimes &&
                names === undefined &&
                this.host.processNames &&
                toInspect.length
              ) {
                waited = true;
                names = await this.host.processNames(toInspect.map((row) => row.pid));
              }
              if (inspectRuntimes && names === null)
                return {
                  targets: activeKnown,
                  signalable: [],
                  readable: false,
                  groupSafe: false,
                  groupReadable: false,
                  unsafeGroupShared: [],
                };
              const unnamedPids = new Set<number>();
              const verifiedName = new Map<string, string>();
              const passByPid = new Map(pass.rows.map((row) => [row.pid, row]));
              if (inspectRuntimes) {
                for (const row of toInspect) {
                  if (findSharedSelfOrAncestor(passByPid, row.pid)) continue;
                  const name = names?.get(row.pid);
                  if (!name) {
                    unnamedPids.add(row.pid);
                    continue;
                  }
                  if (isRuntime(name)) {
                    waited = true;
                    const writes = await this.writesOf(row.pid, folderPrefixes);
                    if (mayBeShared(name, writes)) {
                      const entry: SharedEntry = { pid: row.pid, started: row.started, name };
                      const key = `${row.pid}:${row.started}`;
                      shared.set(key, entry);
                      protectedOwner.set(key, entry);
                      markProtectedSubtree(pass.rows);
                      continue;
                    }
                  }
                  verifiedName.set(`${row.pid}:${row.started}`, name);
                }
                activeKnown = mergeKnown(activeKnown, []);
              }
              let finalPass = pass;
              if (waited) {
                // Re-read after slow ps/file awaits so replaced, new, or exec'd programs are checked.
                const fresh = await readTable();
                if (fresh.rows === null)
                  return {
                    targets: activeKnown,
                    signalable: [],
                    readable: false,
                    groupSafe: false,
                    groupReadable: false,
                    unsafeGroupShared: [],
                  };
                lastRows = fresh.rows;
                if (!groupState.ended && !this.groupStillLives(held, fresh.rows))
                  groupState.ended = true;
                markProtectedSubtree(fresh.rows);
                activeKnown = mergeKnown(activeKnown, []);
                // On macOS, psPass supplies rows without names; re-read current names after slow
                // awaits so a process that exec'd into a shared runtime during lsof is caught.
                let freshNames = fresh.names;
                if (inspectRuntimes && freshNames === undefined && this.host.processNames) {
                  const freshOthers = this.protectedGroups(fresh.rows, taskId);
                  const freshOutside = startedOutside(
                    held.pid,
                    fresh.rows,
                    freshOthers,
                    activeKnown,
                    opts(fresh.rows),
                  );
                  const freshRecipients = groupState.ended
                    ? []
                    : fresh.rows.filter(
                        (row) =>
                          row.exited !== true &&
                          (row.group === held.pid || isDirectPayload(row)) &&
                          !protectedOwner.has(`${row.pid}:${row.started}`),
                      );
                  const recheckPids = new Set<number>();
                  for (const row of freshRecipients) recheckPids.add(row.pid);
                  for (const row of freshOutside) recheckPids.add(row.pid);
                  if (recheckPids.size) {
                    const reread = await this.host.processNames([...recheckPids]);
                    if (reread === null)
                      return {
                        targets: activeKnown,
                        signalable: [],
                        readable: false,
                        groupSafe: false,
                        groupReadable: false,
                        unsafeGroupShared: [],
                      };
                    freshNames = reread;
                  } else {
                    freshNames = new Map();
                  }
                }
                finalPass = { rows: fresh.rows, names: freshNames };
              }
              const finalRows = finalPass.rows;
              if (!finalRows)
                return {
                  targets: activeKnown,
                  signalable: [],
                  readable: false,
                  groupSafe: false,
                  groupReadable: false,
                  unsafeGroupShared: [],
                };
              markProtectedSubtree(finalRows);
              activeKnown = mergeKnown(activeKnown, []);
              const finalByPid = new Map(finalRows.map((row) => [row.pid, row]));
              // Check every living broadcast/forwarded recipient and its ancestry for shared runtimes.
              const unsafeGroupShared = new Map<number, SharedLeftRunning>();
              const liveRecipients = groupState.ended
                ? []
                : finalRows.filter(
                    (row) =>
                      row.exited !== true && (row.group === held.pid || isDirectPayload(row)),
                  );
              for (const row of liveRecipients) {
                const hit = findSharedSelfOrAncestor(finalByPid, row.pid);
                if (hit) unsafeGroupShared.set(hit.pid, { pid: hit.pid, name: hit.name });
              }
              const finalOthers = this.protectedGroups(finalRows, taskId);
              const finalTargets = startedOutside(
                held.pid,
                finalRows,
                finalOthers,
                activeKnown,
                opts(finalRows),
              );
              const targetPids = new Set(finalTargets.map((row) => row.pid));
              const recipientPids = new Set(liveRecipients.map((row) => row.pid));
              // Inspect self and every tracked ancestor (in group, direct payload, or outside tree)
              // so a changed/exec'd ancestor cannot let its unchanged child take a signal.
              const inspectChainState = (pid: number): "ok" | "changed" | "unverified" => {
                const seen = new Set<number>([pid]);
                let cur = finalByPid.get(pid);
                let result: "ok" | "changed" | "unverified" = "ok";
                while (cur) {
                  if (protectedOwner.has(`${cur.pid}:${cur.started}`)) return "unverified";
                  const key = `${cur.pid}:${cur.started}`;
                  const checkedName = verifiedName.get(key);
                  const isSelfOrTracked =
                    cur.pid === pid ||
                    targetPids.has(cur.pid) ||
                    recipientPids.has(cur.pid) ||
                    checkedName !== undefined ||
                    unnamedPids.has(cur.pid);
                  if (isSelfOrTracked) {
                    if (unnamedPids.has(cur.pid)) {
                      if (waited && finalPass.names?.get(cur.pid)) return "changed";
                      result = "unverified";
                    } else if (checkedName === undefined) {
                      return "changed";
                    } else if (
                      finalPass.names !== undefined &&
                      finalPass.names.get(cur.pid) !== checkedName
                    ) {
                      return "changed";
                    }
                  }
                  if (seen.has(cur.parent)) break;
                  seen.add(cur.parent);
                  cur = finalByPid.get(cur.parent);
                }
                return result;
              };
              let inGroupUnverified = false;
              let needsReclassify = false;
              if (inspectRuntimes) {
                if (unsafeGroupShared.size === 0) {
                  for (const row of liveRecipients) {
                    const st = inspectChainState(row.pid);
                    if (st === "changed") {
                      if (waited && attempt + 1 < maxReverify) {
                        needsReclassify = true;
                        break;
                      }
                      inGroupUnverified = true;
                    } else if (st === "unverified") {
                      inGroupUnverified = true;
                    }
                  }
                }
                if (!needsReclassify && waited && attempt + 1 < maxReverify) {
                  for (const row of finalTargets) {
                    if (inspectChainState(row.pid) === "changed") {
                      needsReclassify = true;
                      break;
                    }
                  }
                }
              }
              if (needsReclassify) {
                pass = finalPass;
                continue;
              }
              const signalable = inspectRuntimes
                ? finalTargets.filter((row) => inspectChainState(row.pid) === "ok")
                : finalTargets;
              const unsafeList = [...unsafeGroupShared.values()].sort((a, b) => a.pid - b.pid);
              const groupSafe =
                !groupState.ended &&
                !neverATasks(held.pid, appGroupsOf(finalRows, this.host.owners)) &&
                sameGroup(finalRows).alive &&
                unsafeList.length === 0 &&
                !inGroupUnverified;
              return {
                targets: finalTargets,
                signalable,
                readable: true,
                groupSafe,
                groupReadable: !inGroupUnverified,
                unsafeGroupShared: unsafeList,
              };
            }
            return {
              targets: activeKnown,
              signalable: [],
              readable: false,
              groupSafe: false,
              groupReadable: false,
              unsafeGroupShared: [],
            };
          };
          const initial = await classify(afterSave, []);
          if (initial.unsafeGroupShared.length) {
            await restoreBeforeSignal();
            const list = initial.unsafeGroupShared
              .map((each) => `${each.name} (process ${each.pid})`)
              .join(", ");
            // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
            throw new Error(
              `The run ${hold} cannot be stopped by signalling its group because shared ${initial.unsafeGroupShared.length === 1 ? "runtime" : "runtimes"} ${list} ${initial.unsafeGroupShared.length === 1 ? "is" : "are"} in its group or its direct payload; nothing was stopped.`,
            );
          }
          if (!initial.groupReadable) {
            await restoreBeforeSignal();
            // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
            throw new Error(
              "This computer's process list could not be read, so the run's group could not be checked; nothing was stopped. Try again.",
            );
          }
          confirmCancel();
          const took = initial.groupSafe ? await this.sent(stop, held.pid, "SIGTERM") : false;
          if (!took) groupState.ended = true;
          if (took || initial.signalable.length) signal = "TERM";
          const [groupEnded, slow] = await Promise.all([
            took
              ? this.ended(held, CANCEL_GRACE_MS).then((ok) => {
                  if (ok) groupState.ended = true;
                  return ok;
                })
              : true,
            this.endOutside(initial.targets, initial, "SIGTERM", readTable, classify),
          ]);
          if (!groupEnded || slow.length) {
            // Read again: no program or group takes a kill on a birth read before the grace.
            const beforeKill = await readTable();
            const next = await classify(beforeKill, slow);
            let groupUnverified = false;
            if (!groupEnded && !groupState.ended) {
              if (next.unsafeGroupShared.length) {
                const list = next.unsafeGroupShared
                  .map((each) => `${each.name} (process ${each.pid})`)
                  .join(", ");
                // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
                throw new Error(
                  `The run ${hold} was not killed because shared ${next.unsafeGroupShared.length === 1 ? "runtime" : "runtimes"} ${list} ${next.unsafeGroupShared.length === 1 ? "is" : "are"} in its group or its direct payload; run infinitary-load-axi again to see whether it left the line.`,
                );
              }
              if (!next.groupReadable) groupUnverified = true;
            }
            const killed =
              !groupEnded && !groupState.ended && next.groupSafe
                ? await this.sent(stop, held.pid, "SIGKILL")
                : false;
            if (killed || next.signalable.length) signal = "KILL";
            const [gone, living] = await Promise.all([
              groupUnverified
                ? false
                : killed
                  ? this.ended(held, CANCEL_KILL_MS).then((ok) => {
                      if (ok) groupState.ended = true;
                      return ok;
                    })
                  : true,
              this.endOutside(next.targets, next, "SIGKILL", readTable, classify),
            ]);
            leftShared = this.livingShared(shared, lastRows);
            if (!gone) {
              const extra = [
                living.length
                  ? // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
                    `Programs it started outside its group are still running too: process ${living.map((row) => row.pid).join(", ")}.`
                  : "",
                leftShared.length
                  ? // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
                    `Shared ${leftShared.length === 1 ? "runtime" : "runtimes"} left running: ${leftShared.map((each) => `${each.name} (process ${each.pid})`).join(", ")}.`
                  : "",
              ]
                .filter(Boolean)
                .join(" ");
              if (groupUnverified) {
                // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
                throw new Error(
                  extra
                    ? `This computer's process list could not be read before killing run ${hold}, so its group took no kill signal. ${extra} Run infinitary-load-axi again to see whether it left the line.`
                    : `This computer's process list could not be read before killing run ${hold}, so its group took no kill signal; run infinitary-load-axi again to see whether it left the line.`,
                );
              }
              // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
              throw new Error(
                extra
                  ? `The run ${hold} took a kill signal and its group has not ended yet. ${extra} Run infinitary-load-axi again to see whether it left the line.`
                  : `The run ${hold} took a kill signal and its group has not ended yet; run infinitary-load-axi again to see whether it left the line.`,
              );
            }
            survivors = living;
          } else {
            leftShared = this.livingShared(shared, lastRows);
          }
        }
      }
      confirmCancel();
      if (find())
        this.host.commit(
          this.host.held().filter((each) => each.id !== hold),
          CANCELLED_WHY,
          false,
        );
      await this.host.landed();
    } finally {
      pending.delete(hold);
      if (confirmed) this.host.cancelling.delete(hold);
      else this.host.admit?.();
    }
    if (survivors.length) {
      const sharedWords = leftShared.length
        ? // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
          ` Shared ${leftShared.length === 1 ? "runtime" : "runtimes"} left running: ${leftShared.map((each) => `${each.name} (process ${each.pid})`).join(", ")}.`
        : "";
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      throw new Error(
        `The run ${hold} left the line, but programs it started outside its group did not end: process ${survivors.map((row) => row.pid).join(", ")}.${sharedWords}`,
      );
    }
    return { id: hold, state, signal, ...(leftShared.length ? { shared: leftShared } : {}) };
  }

  /** Whether the run's original group still has any living member with matching leader birth. */
  private groupStillLives(held: Held, rows: readonly ProcessReading[]): boolean {
    const leader = rows.find((row) => row.pid === held.pid);
    if (leader && leader.started !== held.started) return false;
    return rows.some((row) => row.group === held.pid && row.exited !== true);
  }

  /** Where a matched runtime writes relative to the asking task's folders, for `mayBeShared`. */
  private async writesOf(pid: number, folderPrefixes: () => Promise<string[]>): Promise<Writes> {
    if (this.host.runtimeWrites) return this.host.runtimeWrites(pid);
    const prefixes = await folderPrefixes();
    if (!prefixes.length) return { inside: false, outside: false };
    const platform = hostPlatform();
    const written =
      platform === "linux"
        ? await procWrittenFilesComplete(pid)
        : platform === "darwin"
          ? await macWrittenFiles(pid, RESOURCE_READ_TIMEOUT_MS)
          : null;
    if (!written) return { inside: false, outside: false };
    const inside = written.filter((file) => under(file, prefixes)).length;
    return { inside: inside > 0, outside: inside < written.length };
  }

  private livingShared(
    shared: ReadonlyMap<string, { pid: number; started: string; name: string }>,
    rows: readonly ProcessReading[] | null,
  ): SharedLeftRunning[] {
    const byPid = rows ? new Map(rows.map((row) => [row.pid, row])) : undefined;
    const sharedPids = new Set([...shared.values()].map((entry) => entry.pid));
    const hasSharedAncestor = (pid: number): boolean => {
      if (!byPid) return false;
      const visited = new Set<number>([pid]);
      let cur = byPid.get(pid);
      while (cur && !visited.has(cur.parent)) {
        if (sharedPids.has(cur.parent)) return true;
        visited.add(cur.parent);
        cur = byPid.get(cur.parent);
      }
      return false;
    };
    const result: SharedLeftRunning[] = [];
    for (const entry of shared.values()) {
      if (hasSharedAncestor(entry.pid)) continue;
      if (
        !rows ||
        rows.some(
          (row) => row.pid === entry.pid && row.started === entry.started && row.exited !== true,
        )
      )
        result.push({ pid: entry.pid, name: entry.name });
    }
    return result.sort((a, b) => a.pid - b.pid);
  }

  /** Groups that a cancel's outside walk must never enter: the app's own and other tasks' runs. */
  private protectedGroups(rows: readonly ProcessReading[], taskId: string): ReadonlySet<number> {
    const groups = new Set(appGroupsOf(rows, this.host.owners));
    for (const each of this.host.held()) if (each.taskId !== taskId) groups.add(each.pid);
    return groups;
  }

  /**
   * Sends each program outside the group `signal` once and waits for all of them to
   * end, up to the signal's own time; answers those still living. Each reading may
   * add a program one of them (or the group, while it still lives) started since,
   * which takes the signal too. With no readable table or runtime names nothing is
   * signalled, and those known count as living.
   */
  private async endOutside(
    known: ProcessReading[],
    initial: { targets: ProcessReading[]; signalable: ProcessReading[]; readable: boolean },
    signal: "SIGTERM" | "SIGKILL",
    readTable: () => Promise<{
      rows: ProcessReading[] | null;
      names?: ReadonlyMap<number, string>;
    }>,
    classify: (
      pass: { rows: ProcessReading[] | null; names?: ReadonlyMap<number, string> },
      known: readonly ProcessReading[],
    ) => Promise<{ targets: ProcessReading[]; signalable: ProcessReading[]; readable: boolean }>,
  ): Promise<ProcessReading[]> {
    const until = Date.now() + (signal === "SIGTERM" ? CANCEL_GRACE_MS : CANCEL_KILL_MS);
    const took = new Set<string>();
    let living = known;
    let current: { targets: ProcessReading[]; signalable: ProcessReading[]; readable: boolean } =
      initial;
    let first = true;
    while (living.length) {
      if (!first) current = await classify(await readTable(), living);
      first = false;
      living = current.targets;
      if (current.readable) {
        if (!living.length) break;
        for (const row of current.signalable) {
          const program = `${row.pid}:${row.started}`;
          if (took.has(program)) continue;
          took.add(program);
          this.host.stopOutside(row.pid, signal);
        }
      }
      if (Date.now() >= until) break;
      await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
    }
    return living;
  }

  /**
   * The peak of the task's running or just-ended run whose recorded caller is the
   * asking wrapper. A group that has ended leaves the line here rather than at the
   * next pass, so the answer and the release entry carry one figure.
   */
  async peak(taskId: string, caller: number): Promise<LoadPeak> {
    this.host.check();
    const rows = await this.host.rowsFor(caller);
    this.host.check();
    // The wrapper asks while it lives, so its birth stamp tells its run from an
    // earlier one whose caller had the same number; an unreadable table cannot.
    const started = rows?.find((row) => row.pid === caller)?.started;
    const asked = (of?: { pid: number; started: string }): boolean =>
      of?.pid === caller && (started === undefined || of.started === started);
    const held = this.host
      .held()
      .find((held) => held.taskId === taskId && held.state === "running" && asked(held.caller));
    if (held) {
      const gone = await this.ended(held, PEAK_WAIT_MS);
      this.host.check();
      if (gone && this.host.held().some((each) => each.id === held.id))
        this.host.commit(this.host.held().filter((each) => each.id !== held.id));
      await this.host.landed();
      const current = this.host.held().find((each) => each.id === held.id);
      if (current)
        return {
          id: current.id,
          demand: current.demand,
          ...this.peakOf(current),
          ended: false,
          ...(this.host.cancelling.get(current.id) ? { cancelled: true as const } : {}),
        };
    }
    const now = this.host.now();
    const run = this.host
      .leftRuns()
      .findLast(
        (run) =>
          run.taskId === taskId &&
          run.until > now &&
          (held ? run.id === held.id : asked(run.caller)),
      );
    if (!run)
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      throw new Error("This task has no run started by that process in this computer's line.");
    return {
      id: run.id,
      demand: run.demand,
      readings: run.readings,
      ...(run.peakBytes === undefined ? {} : { peakBytes: run.peakBytes }),
      ...(run.peakFootprint ? { peakFootprint: true } : {}),
      ended: true,
      ...(run.cancelled ? { cancelled: true as const } : {}),
    };
  }

  private peakOf(held: Held): Pick<LoadPeak, "peakBytes" | "peakFootprint" | "readings"> {
    const peak = this.host.peaks.get(held.id);
    if (!peak) return { readings: 0 };
    return {
      peakBytes: peak.bytes,
      ...(peak.footprint ? { peakFootprint: true } : {}),
      readings: peak.readings,
    };
  }

  /** A running hold's peak for its journal entries; a waiting hold has none. */
  peakFields(held: Held): Partial<Pick<LoadPeak, "peakBytes" | "peakFootprint" | "readings">> {
    return held.state === "running" ? this.peakOf(held) : {};
  }

  /**
   * Whether the run's group has ended within `ms`, looking every `CANCEL_POLL_MS`,
   * then once in a fresh process table, which may list it with no living process (`noneLiving`).
   */
  private async ended(held: Held, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (this.host.groupLives(held)) {
      if (Date.now() >= until) return this.noneLiving(held.pid);
      await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
    }
    return true;
  }

  /**
   * Whether a fresh process table lists no living process in the group. Signal zero
   * reads a group left holding only zombies, which a parent outside it never reaps,
   * as living (a Mac answers EPERM, Linux success), though nothing in it runs or can
   * take a signal (#1139). Unknown on an unreadable table, so not ended. Windows has
   * no zombies: there the group is a job, which exists while a program is in it.
   */
  private async noneLiving(group: number): Promise<boolean> {
    if (hostPlatform() === "win32") return false;
    const rows = await this.host.processes();
    return rows?.every((row) => row.group !== group || row.exited === true) ?? false;
  }

  /**
   * Sends the group a signal; false when it could take none because it had ended.
   * A Mac refuses any signal to a group of zombies alone with EPERM, which a group
   * holding another user's living process answers too, so the table tells them apart.
   */
  private async sent(
    stop: (group: number, signal: "SIGTERM" | "SIGKILL") => void,
    group: number,
    signal: "SIGTERM" | "SIGKILL",
  ): Promise<boolean> {
    try {
      stop(group, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM" && (await this.noneLiving(group)))
        return false;
      throw error;
    }
  }

  /**
   * Saves each running hold's launch that this table shows (`tableLaunch`),
   * as a receipt does, from the earliest birth `after` gives it, none for a
   * hold that can take none.
   */
  tableLaunches(rows: readonly ProcessReading[], after: (held: Held) => number | undefined): void {
    const found = new Map<string, Launch>();
    for (const held of this.host.held()) {
      const since = held.state === "running" && !held.launch ? after(held) : undefined;
      const launch = since === undefined ? undefined : tableLaunch(held, rows, since);
      if (launch) found.set(held.id, launch);
    }
    if (!found.size) return;
    this.host.commit(
      this.host.held().map((row) => {
        const launch = found.get(row.id);
        return launch ? { ...row, launch } : row;
      }),
    );
    const now = this.host.now();
    for (const id of found.keys()) this.host.verified.set(id, now);
  }

  async receipt(taskId: string, input: LoadReceipt, permitted?: () => boolean): Promise<void> {
    this.host.check();
    if (
      !input ||
      !Number.isSafeInteger(input.pid) ||
      !Number.isSafeInteger(input.payload) ||
      input.pid <= 0 ||
      input.payload <= 0 ||
      typeof input.started !== "string" ||
      !input.started
    )
      throw new Error("The launch has no process identity.");
    const rows = await this.host.processes();
    const utc = input.started.startsWith("utc:");
    const payload = utc
      ? await readReceiptProcess(input.payload)
      : rows?.find((row) => row.pid === input.payload);
    this.host.check();
    if (permitted && !permitted()) throw new Error("This task no longer has a load command.");
    const held = this.host.held().find((held) => held.id === input.hold && held.taskId === taskId);
    const leader = rows?.find((row) => row.pid === input.pid);
    if (
      held?.state !== "running" ||
      held.pid !== input.pid ||
      leader?.group !== held.pid ||
      leader.started !== held.started ||
      payload?.group !== held.pid ||
      (utc ? `utc:${payload.started}` : payload.started) !== input.started ||
      payload.pid === held.pid ||
      payload.exited === true ||
      leader.exited === true
    )
      throw new Error("The launch does not belong to this living admitted group.");
    if (held.launch) {
      if (held.launch.pid !== input.payload || held.launch.started !== input.started)
        throw new Error("This hold already verified a different launch.");
      await this.host.landed();
      return;
    }
    // Save before acknowledgment. A lost answer can repeat this exact receipt,
    // never the payload creation. The store contains identities only.
    this.host.commit(
      this.host
        .held()
        .map((row) =>
          row.id === held.id
            ? { ...row, launch: { pid: input.payload, started: input.started } }
            : row,
        ),
    );
    await this.host.landed();
    if (this.host.held().some((row) => row.id === held.id))
      this.host.verified.set(held.id, this.host.now());
  }
}
