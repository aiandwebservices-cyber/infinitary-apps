import type { LoadDemand, LoadEnding } from "@shared/load";
import { loadDemandSchema } from "@shared/load";
import { RESOURCE_READ_TIMEOUT_MS } from "@shared/resourceReadTimeout";
import { z } from "zod";
import { hostPlatform } from "../platform";
import { appGroupsOf, type GroupOwners, NOT_SIGNALLED, neverATasks } from "./groupOwners";
import { childrenByParent, startedOutside, stopOutside } from "./loadGroup";
import { macCancelPass, macWrittenFiles, procWrittenFilesComplete } from "./openFiles";
import type { ProcessReading } from "./processResources";
import { readProcessPass, readReceiptProcess } from "./processResources";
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
// i18n-exempt: a refusal the crewmate's command reads, served to a model in English
const UNREADABLE_GROUP =
  "This computer's process list could not be read, so the run's group could not be checked; nothing was stopped. Try again.";

type CancelSnap = { rows: ProcessReading[] | null; names?: ReadonlyMap<number, string> };
type SharedEntry = { pid: number; started: string; name: string };
type Evaluated = {
  targets: ProcessReading[];
  signalable: ProcessReading[];
  readable: boolean;
  groupLive: boolean;
  otherInGroup: ProcessReading[] | null;
};
const unreadableEval = (targets: ProcessReading[]): Evaluated => ({
  targets,
  signalable: [],
  readable: false,
  groupLive: false,
  otherInGroup: null,
});
const fmtShared = (list: readonly SharedLeftRunning[]): string =>
  list.map((each) => `${each.name} (process ${each.pid})`).join(", ");
const rtWord = (n: number): string => (n === 1 ? "runtime" : "runtimes");
function findAncestor<T>(
  byPid: ReadonlyMap<number, ProcessReading>,
  pid: number,
  match: (row: ProcessReading) => T | undefined,
  includeSelf = true,
): T | undefined {
  const seen = new Set<number>([pid]);
  let cur = byPid.get(pid);
  if (!includeSelf && cur) cur = byPid.get(cur.parent);
  while (cur) {
    const hit = match(cur);
    if (hit !== undefined) return hit;
    if (seen.has(cur.parent)) break;
    seen.add(cur.parent);
    cur = byPid.get(cur.parent);
  }
  return undefined;
}

/** Matches a process row against a saved launch birth, including Mac `utc:` receipts vs local `bornMs`. */
function sameLaunchBirth(row: ProcessReading, launchStarted: string): boolean {
  if (row.started === launchStarted) return true;
  if (!launchStarted.startsWith("utc:") || row.bornMs === undefined) return false;
  if (row.started.startsWith("linux:") || isWindowsBirth(row.started)) return false;
  const ms = Date.parse(`${launchStarted.slice(4)} UTC`);
  return Number.isFinite(ms) && row.bornMs === ms;
}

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
  directKill?: true;
  shared?: SharedLeftRunning[];
};
/**
 * What a run's wrapper prints when its program ends: the declaration beside the
 * most memory its programs held together in any of the line's readings, or by
 * Windows' own count of the run's job, which needs no reading (`readings` may be
 * 0); absent when neither measured it (`peakFootprint` and `peakCommitted` say which count it is). `ended` is false while processes of its group still run.
 * `cancelled` says its task's cancel ended the run while its program still ran: on
 * Windows the cancel ends that program with status 143, which Git Bash reads as 0
 * for one of its own programs, so the wrapper learns the cancel from here.
 */
export type LoadPeak = {
  id: string;
  demand: LoadDemand;
  peakBytes?: number;
  peakFootprint?: true;
  /** The peak is committed memory (`peakCommittedSchema`), and Windows counts it even with no reading. */
  peakCommitted?: true;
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

/** A running hold's highest reading, whether it is a footprint or committed memory, how many readings measured it, and those sorted. */
export type RunPeak = {
  bytes: number;
  footprint?: true;
  committed?: true;
  readings: number;
  reads: number[];
};

/** A run's peak as its wrapper, journal entries and ended record carry it. */
export type PeakFields = Pick<
  LoadPeak,
  "peakBytes" | "peakFootprint" | "peakCommitted" | "readings"
>;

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
  /** One consistent process snapshot carrying program names alongside rows (Linux / macOS). */
  processPass?: () => Promise<{
    rows: ProcessReading[] | null;
    names?: ReadonlyMap<number, string>;
  }>;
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
  /** The most memory the hold's Windows job had committed, by the system's own count; undefined elsewhere. */
  jobPeak: (held: Held) => number | undefined;
  verified: Map<string, number>;
  leftRuns: () => (LoadPeak & {
    taskId: string;
    caller?: { pid: number; started: string };
    until: number;
  })[];
};

/** Optional cancel dependencies a `LoadLine` caller or test may pass. */
export type LoadCancelOptions = Pick<LoadRunHost, "taskFolders" | "runtimeWrites"> & {
  stopOutside?: LoadRunHost["stopOutside"];
  cancelPass?: LoadRunHost["processPass"];
};

/** Resolves cancel defaults for `LoadLine`; stand-in `stopGroup` refuses implicit real-PID signals. */
export function cancelDeps(
  options: LoadCancelOptions & { processes?: LoadRunHost["processes"]; stopGroup?: unknown },
): Pick<LoadRunHost, "processPass" | "taskFolders" | "runtimeWrites" | "stopOutside"> {
  const { processes, cancelPass, taskFolders, runtimeWrites } = options;
  const fallbackOutside: LoadRunHost["stopOutside"] = options.stopGroup
    ? () => {
        throw new Error("LoadLine with a stand-in stopGroup must also supply stopOutside.");
      }
    : stopOutside;
  return {
    processPass:
      cancelPass ??
      (processes
        ? async () => ({ rows: await processes() })
        : () =>
            hostPlatform() === "darwin"
              ? macCancelPass(RESOURCE_READ_TIMEOUT_MS)
              : readProcessPass()),
    taskFolders,
    runtimeWrites,
    stopOutside: options.stopOutside ?? fallbackOutside,
  };
}

export class LoadRunCalls {
  /** Holds currently inside a cancel attempt, preventing concurrent rollback/signal races. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly host: LoadRunHost) {}

  /**
   * Stops one of the task's own runs, waiting or running: its group and outside
   * programs still tied to it (`startedOutside`) take a termination signal, then
   * a kill after `CANCEL_GRACE_MS` (or kills the group directly without a group
   * termination signal when the direct payload detached outside and is protected,
   * so the supervisor cannot relay TERM to it), and it leaves the line keeping no
   * place. Another task's hold reads as nonexistent; an unshown group takes no signal.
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
    const pending = this.host.cancellingPending ?? this.inFlight;
    if (pending.has(hold) || this.host.cancelling.has(hold))
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      throw new Error(`The run ${hold} is already being cancelled.`);
    pending.add(hold);
    let [confirmed, sharedUnreadable, sharedCount, directKill] = [false, false, 0, false];
    let [survivors, leftShared]: [ProcessReading[], SharedLeftRunning[]] = [[], []];
    let [state, signal]: [Held["state"], LoadCancel["signal"]] = [held.state, "none"];
    try {
      const readTable = async (): Promise<CancelSnap> =>
        this.host.processPass ? this.host.processPass() : { rows: await this.host.processes() };
      const rows = (await readTable()).rows;
      this.host.check();
      if (rows === null) throw new Error(UNREADABLE_GROUP);
      if (
        neverATasks(held.pid, appGroupsOf(rows, this.host.owners)) ||
        !shownTheTasks(held, this.host.owners)
      )
        throw new Error(NOT_SIGNALLED);
      const { leader, alive: same } = this.groupStatus(held, rows);
      const current = find();
      if (!current) throw new Error(`The run ${hold} has already ended; nothing was stopped.`);
      state = current.state;
      // The group leader is the supervisor, or on Windows the wrapper, that waits
      // for the program, so a living leader means the cancel ends a running program.
      const running =
        state === "running" && leader?.started === held.started && leader.exited !== true;
      const hadOver = current.over === true;
      const leftKey = `${held.pid}:${held.started}`;
      // Confirm terminal cancel markers only after pre-signal checks pass so a refusal keeps the hold.
      const confirmCancel = (): void => {
        if (confirmed) return;
        confirmed = true;
        this.host.cancelling.set(hold, running);
        // A held claim from the ended wrapper may wake on a table read before the
        // signal and would join the line again, as a caller-ended group's would;
        // on Windows a waiting wrapper outlives the termination and reads this refusal.
        this.host.left.set(leftKey, CANCELLED_GONE[state]);
      };
      const restoreBeforeSignal = async (): Promise<void> => {
        if (confirmed || hadOver || this.host.isProgramOver?.(hold) || !find()?.over) return;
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
          // Best-effort restore when disk is unavailable.
        }
      };
      // Saved before signalling so an app stop during grace does not leave this run looking active.
      try {
        this.host.commit(
          this.host.held().map((each) => (each.id === hold ? { ...each, over: true } : each)),
        );
        await this.host.landed();
      } catch {
        // A full disk must still allow stopping the run.
      }
      if (same) {
        // Re-read after the disk save because PIDs can change hands while disk I/O waits.
        const afterSave = await readTable();
        this.host.check();
        if (afterSave.rows === null) {
          await restoreBeforeSignal();
          throw new Error(UNREADABLE_GROUP);
        }
        if (neverATasks(held.pid, appGroupsOf(afterSave.rows, this.host.owners))) {
          await restoreBeforeSignal();
          throw new Error(NOT_SIGNALLED);
        }
        if (this.groupStatus(held, afterSave.rows).alive) {
          const isWindows = hostPlatform() === "win32";
          const stop = this.host.stopGroup();
          const groupState = { ended: false };
          const shared = new Map<string, SharedEntry>();
          // Protected (pid:started) identities for shared runtimes and observed descendants so
          // reparented children stay excluded across passes without protecting recycled PIDs.
          const protectedOwner = new Map<string, SharedEntry>();
          // Retained (pid -> started) relay vetoes across omitted rows until safely reclassified.
          const protectedRelays = new Map<number, string>();
          let prefixes: string[] | undefined;
          const folderPrefixes = async (): Promise<string[]> => {
            if (!prefixes) prefixes = await prefixesOf(this.host.taskFolders?.(taskId) ?? []);
            return prefixes;
          };
          // `load-supervisor.c` forwards SIGTERM to its direct payload even after setsid/setpgid.
          const isDirectPayload = (row: ProcessReading): boolean =>
            held.launch
              ? row.pid === held.launch.pid &&
                (row.parent === held.pid || sameLaunchBirth(row, held.launch.started))
              : row.parent === held.pid;
          const keyOf = (r: ProcessReading) => `${r.pid}:${r.started}`;
          const mergeKnown = (
            prev: readonly ProcessReading[],
            extra: readonly ProcessReading[],
          ) => [
            ...new Map(
              [...prev, ...extra]
                .filter((r) => !protectedOwner.has(keyOf(r)))
                .map((r) => [keyOf(r), r] as const),
            ).values(),
          ];
          const markProtectedSubtree = (rows: readonly ProcessReading[]): void => {
            if (!protectedOwner.size) return;
            const below = childrenByParent(rows);
            const queue = rows.flatMap((r) => {
              const owner = protectedOwner.get(keyOf(r));
              return owner ? [{ row: r, owner }] : [];
            });
            for (const { row, owner } of queue)
              for (const child of below.get(row.pid) ?? [])
                if (!protectedOwner.has(keyOf(child))) {
                  protectedOwner.set(keyOf(child), owner);
                  queue.push({ row: child, owner });
                }
          };
          const sharedHit = (byPid: ReadonlyMap<number, ProcessReading>, pid: number) =>
            findAncestor(byPid, pid, (r) => protectedOwner.get(keyOf(r)));
          const select = (rows: readonly ProcessReading[], known: readonly ProcessReading[]) => {
            const liveNow = !groupState.ended && this.groupStatus(held, rows).alive;
            if (!liveNow) groupState.ended = true;
            markProtectedSubtree(rows);
            const launch = !isWindows && liveNow ? held.launch : undefined;
            const seed = launch
              ? rows.filter(
                  (r) =>
                    !r.exited &&
                    r.group !== held.pid &&
                    r.pid === launch.pid &&
                    sameLaunchBirth(r, launch.started),
                )
              : [];
            const clean = mergeKnown(known, seed);
            const skip = new Set(
              rows.filter((r) => protectedOwner.has(keyOf(r))).map((r) => r.pid),
            );
            const groupLive =
              liveNow && !neverATasks(held.pid, appGroupsOf(rows, this.host.owners));
            const protectedSet = this.protectedGroups(rows, taskId);
            const outside = startedOutside(held.pid, rows, protectedSet, clean, {
              started: held.started,
              groupLives: groupLive,
              skip,
            });
            return { groupLive, outside, known: mergeKnown(clean, outside), protectedSet };
          };
          const classify = async (
            initialSnap: CancelSnap,
            known: readonly ProcessReading[],
          ): Promise<Evaluated> => {
            let snap = initialSnap;
            let activeKnown = mergeKnown(known, []);
            const safe = new Set<string>();
            for (let attempt = 0; attempt < 4; attempt++) {
              if (!snap.rows) return unreadableEval(activeKnown);
              const sel = select(snap.rows, activeKnown);
              activeKnown = sel.known;
              const inspectRuntimes = !isWindows && snap.names !== undefined;
              let waited = false;
              const unnamed = new Set<number>();
              const byPid = new Map(snap.rows.map((r) => [r.pid, r]));
              const relayCandidates =
                !isWindows && sel.groupLive
                  ? snap.rows.filter((r) => !r.exited && r.group !== held.pid && isDirectPayload(r))
                  : [];
              const inProtected = (pid: number): boolean =>
                findAncestor(byPid, pid, (r) =>
                  sel.groupLive && r.group === held.pid
                    ? false
                    : sel.protectedSet.has(r.group)
                      ? true
                      : undefined,
                ) === true;
              const unnamedHit = (pid: number): boolean =>
                unnamed.size > 0 &&
                findAncestor(byPid, pid, (r) => (unnamed.has(r.pid) ? true : undefined)) === true;
              for (const [pid, started] of protectedRelays) {
                const cur = byPid.get(pid);
                if (cur && (cur.started !== started || cur.exited || cur.group === held.pid))
                  protectedRelays.delete(pid);
              }
              if (inspectRuntimes) {
                const toInspect = new Map(sel.outside.map((r) => [r.pid, r]));
                for (const r of relayCandidates) if (!inProtected(r.pid)) toInspect.set(r.pid, r);
                for (const row of toInspect.values()) {
                  if (sharedHit(byPid, row.pid)) continue;
                  const name = snap.names?.get(row.pid);
                  if (!name) {
                    unnamed.add(row.pid);
                    continue;
                  }
                  const rtKey = `${keyOf(row)}:${name}`;
                  if (!isRuntime(name) || safe.has(rtKey)) continue;
                  waited = true;
                  if (mayBeShared(name, await this.writesOf(row.pid, folderPrefixes))) {
                    const entry: SharedEntry = { pid: row.pid, started: row.started, name };
                    shared.set(keyOf(row), entry);
                    protectedOwner.set(keyOf(row), entry);
                    markProtectedSubtree(snap.rows);
                  } else safe.add(rtKey);
                }
                activeKnown = mergeKnown(activeKnown, []);
              }
              for (const r of relayCandidates) {
                if (
                  inProtected(r.pid) ||
                  sharedHit(byPid, r.pid) !== undefined ||
                  unnamedHit(r.pid)
                )
                  protectedRelays.set(r.pid, r.started);
                else if (!waited) protectedRelays.delete(r.pid);
              }
              if (waited) {
                // Re-read one fresh consistent snapshot after slow file reads before signalling.
                const fresh = await readTable();
                if (fresh.rows === null || attempt + 1 >= 4) return unreadableEval(activeKnown);
                snap = fresh;
                continue;
              }
              const signalable = inspectRuntimes
                ? sel.outside.filter((r) => !sharedHit(byPid, r.pid) && !unnamedHit(r.pid))
                : sel.outside;
              const otherInGroup =
                !isWindows && sel.groupLive && protectedRelays.size > 0
                  ? snap.rows.filter((r) => !r.exited && r.group === held.pid && r.pid !== held.pid)
                  : null;
              return {
                targets: sel.outside,
                signalable,
                readable: true,
                groupLive: sel.groupLive,
                otherInGroup,
              };
            }
            return unreadableEval(activeKnown);
          };
          const waitGroup = (ms: number) =>
            this.ended(held, ms).then((ok) => {
              if (ok) groupState.ended = true;
              return ok;
            });
          const refreshShared = async (): Promise<void> => {
            sharedCount = shared.size;
            if (!sharedCount) return;
            const post = await readTable();
            if (!post.rows) {
              sharedUnreadable = true;
              leftShared = [];
              return;
            }
            leftShared = this.livingShared(shared, post.rows);
          };
          const initial = await classify(afterSave, []);
          if (!initial.readable) {
            await restoreBeforeSignal();
            throw new Error(UNREADABLE_GROUP);
          }
          confirmCancel();
          // Skip group SIGTERM when the direct detached payload is protected so load-supervisor.c
          // does not relay TERM to it; give other in-group members TERM, then SIGKILL the group.
          const directProtected = initial.otherInGroup !== null;
          const triedTerm = initial.groupLive && !directProtected;
          const took = triedTerm ? await this.sent(stop, held, "SIGTERM") : false;
          if (triedTerm && !took) groupState.ended = true;
          for (const row of initial.otherInGroup ?? []) this.host.stopOutside(row.pid, "SIGTERM");
          const termOutside =
            triedTerm && !took && initial.targets.length
              ? await classify(await readTable(), initial.targets)
              : initial;
          const waitOther = async (): Promise<boolean> => {
            const watched = initial.otherInGroup ?? [];
            const until = Date.now() + CANCEL_GRACE_MS;
            while (watched.length && Date.now() < until) {
              const cur = (await readTable()).rows;
              const live = (w: ProcessReading) =>
                cur?.some((r) => r.pid === w.pid && r.started === w.started && r.exited !== true);
              if (cur && !watched.some(live)) break;
              await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
            }
            return false;
          };
          const [groupEnded, termResult] = await Promise.all([
            took ? waitGroup(CANCEL_GRACE_MS) : directProtected ? waitOther() : true,
            this.endOutside(termOutside.targets, termOutside, "SIGTERM", readTable, classify),
          ]);
          if (took || initial.otherInGroup?.length || termResult.sent) signal = "TERM";
          const slow = termResult.living;
          if (!groupEnded || slow.length) {
            const beforeKill = await readTable();
            const next = await classify(beforeKill, slow);
            const groupUnverified = !groupEnded && !groupState.ended && !next.readable;
            const triedKill = !groupEnded && !groupState.ended && next.groupLive;
            const killed = triedKill ? await this.sent(stop, held, "SIGKILL") : false;
            if (triedKill && !killed) groupState.ended = true;
            const killOutside =
              triedKill && !killed && next.targets.length
                ? await classify(await readTable(), next.targets)
                : next;
            const [gone, killResult] = await Promise.all([
              groupUnverified ? false : killed ? waitGroup(CANCEL_KILL_MS) : true,
              this.endOutside(killOutside.targets, killOutside, "SIGKILL", readTable, classify),
            ]);
            if (killed || killResult.sent) signal = "KILL";
            if (directProtected && killed) directKill = true;
            const living = killResult.living;
            await refreshShared();
            if (!gone) {
              const extra = [
                living.length
                  ? // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
                    `Programs it started outside its group are still running too: process ${living.map((r) => r.pid).join(", ")}.`
                  : "",
                this.sharedDetail(leftShared, sharedUnreadable, sharedCount),
              ]
                .filter(Boolean)
                .join(" ");
              // i18n-exempt: refusals the crewmate's command reads, served to a model in English
              const head = groupUnverified
                ? `This computer's process list could not be read before killing run ${hold}, so its group took no kill signal`
                : `The run ${hold} took a kill signal and its group has not ended yet`;
              // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
              const tail = "Run infinitary-load-axi again to see whether it left the line.";
              throw new Error(
                extra
                  ? `${head}. ${extra} ${tail}`
                  : `${head}; ${tail[0]?.toLowerCase()}${tail.slice(1)}`,
              );
            }
            survivors = living;
          } else {
            await refreshShared();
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
    const note = this.sharedDetail(leftShared, sharedUnreadable, sharedCount);
    if (survivors.length)
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      throw new Error(
        `The run ${hold} left the line, but programs it started outside its group did not end: process ${survivors.map((row) => row.pid).join(", ")}.${note ? ` ${note}` : ""}`,
      );
    if (sharedUnreadable)
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      throw new Error(
        `The run ${hold} left the line, but ${note[0]?.toLowerCase()}${note.slice(1)}`,
      );
    const res: LoadCancel = { id: hold, state, signal };
    if (directKill) res.directKill = true;
    if (leftShared.length) res.shared = leftShared;
    return res;
  }

  private sharedDetail(
    leftShared: readonly SharedLeftRunning[],
    unreadable: boolean,
    count: number,
  ): string {
    if (leftShared.length)
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      return `Shared ${rtWord(leftShared.length)} left running: ${fmtShared(leftShared)}.`;
    if (unreadable)
      // i18n-exempt: a refusal the crewmate's command reads, served to a model in English
      return `This computer's process list could not be read afterward to confirm whether spared shared ${rtWord(count)} still run.`;
    return "";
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
    shared: ReadonlyMap<string, SharedEntry>,
    rows: readonly ProcessReading[],
  ): SharedLeftRunning[] {
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const pids = new Set([...shared.values()].map((e) => e.pid));
    const isChild = (e: SharedEntry) =>
      findAncestor(byPid, e.pid, (r) => (pids.has(r.pid) ? true : undefined), false);
    const live = (e: SharedEntry) =>
      rows.some((r) => r.pid === e.pid && r.started === e.started && r.exited !== true);
    return [...shared.values()]
      .filter((e) => !isChild(e) && live(e))
      .map(({ pid, name }) => ({ pid, name }))
      .sort((a, b) => a.pid - b.pid);
  }

  /** Groups that a cancel's outside walk must never enter: the app's own and other tasks' runs. */
  private protectedGroups(rows: readonly ProcessReading[], taskId: string): ReadonlySet<number> {
    const groups = new Set(appGroupsOf(rows, this.host.owners));
    for (const each of this.host.held()) if (each.taskId !== taskId) groups.add(each.pid);
    return groups;
  }

  /** Sends each outside program `signal` once and polls until exit or timeout. */
  private async endOutside(
    known: ProcessReading[],
    initial: Pick<Evaluated, "targets" | "signalable" | "readable">,
    signal: "SIGTERM" | "SIGKILL",
    readTable: () => Promise<CancelSnap>,
    classify: (
      pass: CancelSnap,
      known: readonly ProcessReading[],
    ) => Promise<Pick<Evaluated, "targets" | "signalable" | "readable">>,
  ): Promise<{ living: ProcessReading[]; sent: boolean }> {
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
    return { living, sent: took.size > 0 };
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
      ...(run.peakCommitted ? { peakCommitted: true } : {}),
      ended: true,
      ...(run.cancelled ? { cancelled: true as const } : {}),
    };
  }

  private peakOf(held: Held): PeakFields {
    const peak = this.host.peaks.get(held.id);
    // Two readings can miss a run's highest moment, or the whole of a short run; Windows' count misses neither.
    const counted = this.host.jobPeak(held);
    if (counted !== undefined && (!peak || peak.committed))
      return {
        peakBytes: Math.max(counted, peak?.bytes ?? 0),
        peakCommitted: true,
        readings: peak?.readings ?? 0,
      };
    if (!peak) return { readings: 0 };
    return {
      peakBytes: peak.bytes,
      ...(peak.footprint ? { peakFootprint: true } : {}),
      ...(peak.committed ? { peakCommitted: true } : {}),
      readings: peak.readings,
    };
  }

  /** A running hold's peak for its journal entries; a waiting hold has none. */
  peakFields(held: Held): Partial<PeakFields> {
    return held.state === "running" ? this.peakOf(held) : {};
  }

  /** Leader row and whether the run's group still lives in `rows`, falling back to `groupLives` when omitted. */
  private groupStatus(held: Held, rows: readonly ProcessReading[]) {
    const leader = rows.find((row) => row.pid === held.pid);
    const members = rows.filter((row) => row.group === held.pid);
    // The leader's birth is the group's identity; an exited-only group has ended (#1139).
    const alive =
      !(members.length && members.every((row) => row.exited === true)) &&
      (leader ? leader.started === held.started : members.length > 0 || this.host.groupLives(held));
    return { leader, alive };
  }

  /**
   * Whether the run's group has ended within `ms`, looking every `CANCEL_POLL_MS`,
   * then once in a fresh process table, which may list it with no living process (`noneLiving`).
   */
  private async ended(held: Held, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (this.host.groupLives(held)) {
      if (Date.now() >= until) return this.noneLiving(held);
      await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
    }
    return true;
  }

  /**
   * Whether a fresh process table shows the group ended (`!groupStatus.alive`): a listed group of
   * zombies alone (#1139) or a replaced leader has ended, while a group omitted from the table
   * falls back to `groupLives`. Unknown on an unreadable table, so not ended. Windows has no
   * zombies: there the group is a job, which exists while a program is in it.
   */
  private async noneLiving(held: Held): Promise<boolean> {
    if (hostPlatform() === "win32") return false;
    const rows = await this.host.processes();
    return rows ? !this.groupStatus(held, rows).alive : false;
  }

  /**
   * Sends the group a signal; false when it could take none because it had ended.
   * A Mac refuses any signal to a group of zombies alone with EPERM, which a group
   * holding another user's living process answers too, so the table tells them apart.
   */
  private async sent(
    stop: (group: number, signal: "SIGTERM" | "SIGKILL") => void,
    held: Held,
    signal: "SIGTERM" | "SIGKILL",
  ): Promise<boolean> {
    try {
      stop(held.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM" && (await this.noneLiving(held)))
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
