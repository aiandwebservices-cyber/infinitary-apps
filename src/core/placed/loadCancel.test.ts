import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ResourceObservation } from "@shared/resources";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { answerTaskAxiCommand, commandHelpAnswer } from "../axi/cli";
import { loadAxi } from "../axi/loadCommands";
import * as platform from "../platform";
import { startedOutside, stopOutside } from "./loadGroup";
import { type LoadCancel, LoadLine } from "./loadLine";
import * as openFiles from "./openFiles";
import { parseMacCancelPass, writtenFilesFromLsof } from "./openFiles";
import * as processResources from "./processResources";
import { type ProcessReading, processesFromPs } from "./processResources";
import type { Writes } from "./sharedRuntimes";

// INF-10198 finding 2, the captain's pick to build it: crewmates stopped their own heavy runs
// with pkill on command text and ended other tasks' runs. Two rules follow from it, each
// checked here on the real LoadLine with its process table and group signals stood in:
// only the task that owns a run can cancel it or see it, and a cancelled run keeps no place
// in the line whatever order its group's end, the sampler's pass and its wrapper's held
// claim come in (docs/heavy-runs.md, "Cancelling a run").
// Fixture: recorded Mac ps rows, a crewmate's wrapper (parent 4210) leading each run's group,
// and the 14-processor reading with 9.5 idle, so a 4-processor run starts and 6-processor
// runs wait behind it.

const gib = 1024 ** 3;
const reading: ResourceObservation = {
  epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
  sequence: 1,
  status: "sampled",
  sampleMs: 2000,
  cpu: { logicalCpus: 14, idleFraction: 9.5 / 14 },
  memory: {
    totalBytes: 24 * gib,
    freeBytes: 16 * gib,
    availableBytes: 16 * gib,
    memoryPressure: "normal",
  },
};
const leader = (pid: number): ProcessReading[] =>
  processesFromPs(`  ${pid - 1}  4210  4210 0:00.02  2800 Tue Nov  3 21:25:10 2026
  ${pid}  ${pid - 1}  ${pid} 0:00.03  3100 Tue Nov  3 21:25:10 2026
`) ?? [];
const small = { cpu: 4, memoryBytes: gib };
const large = { cpu: 6, memoryBytes: 4 * gib };

const lines: LoadLine[] = [];
afterEach(() => {
  for (const line of lines.splice(0)) line.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Signal = "SIGTERM" | "SIGKILL";

/**
 * A line over the given groups. A signal ends its group at once unless `survives` names it;
 * the sampler's table changes only on `pass`, so a claim between them reads the table from
 * before the signal, as the app's sampler does.
 */
function setup(pids: number[], survives: (pid: number, signal: Signal) => boolean = () => false) {
  let rows = pids.flatMap(leader);
  const live = new Set(pids);
  const signals: [number, Signal][] = [];
  const clock = { now: 0 };
  let onSignal: (() => void) | undefined;
  const line = new LoadLine({
    stateFile: join(scratchDir("load-cancel-"), "holds.json"),
    now: () => clock.now,
    wallClock: () => clock.now,
    processes: async () => rows,
    groupExists: (pid) => live.has(pid),
    stopGroup: (pid, signal) => {
      signals.push([pid, signal]);
      if (survives(pid, signal)) return;
      live.delete(pid);
      rows = rows.filter((row) => row.group !== pid && row.pid !== pid - 1);
      onSignal?.();
    },
  });
  lines.push(line);
  const pass = (ms = 0) => {
    clock.now += ms;
    line.observe(reading, rows);
  };
  const add = (pid: number) => {
    rows = [...rows, ...leader(pid)];
    live.add(pid);
  };
  pass();
  return {
    line,
    signals,
    pass,
    add,
    replace: (next: ProcessReading[]) => {
      rows = next;
    },
    whenSignalled: (run: () => void) => {
      onSignal = run;
    },
  };
}

/** A cancel saves the run as over before its signal, on a disk the faked clock does not pass. */
async function overSaved(line: LoadLine): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await line.written();
}

describe("who may cancel or list a run", () => {
  // Rule: only the task that owns a run can cancel it or see it listed, whichever task asks
  // and whichever hold id it names. Bounded check: every asking task among three (one with a
  // running run, one with two waiting runs, one with none) against every hold id in the line
  // and one the line never gave, 12 cases on a fresh line each.
  const owners = { A: [4302], B: [4403, 4503], C: [] as number[] };
  const askers = Object.keys(owners) as (keyof typeof owners)[];

  async function filled() {
    const f = setup([4302, 4403, 4503]);
    const ids = new Map<number, string>();
    for (const asker of askers)
      for (const pid of owners[asker]) {
        const run = await f.line
          .forTask(asker)
          .claim({ pid, demand: pid === 4302 ? small : large });
        if (!run.id) throw new Error("each run holds a place");
        ids.set(pid, run.id);
      }
    return { ...f, ids };
  }

  it("lists to each task exactly its own runs", async () => {
    const f = await filled();
    for (const asker of askers)
      expect(f.line.forTask(asker).groups()).toEqual(
        owners[asker].map((pid) => ({
          id: f.ids.get(pid),
          state: pid === 4302 ? "running" : "waiting",
          pid,
        })),
      );
  });

  const holds = [4302, 4403, 4503, 0];
  for (const asker of askers)
    for (const target of holds)
      it(`task ${asker} naming ${target ? `the run of group ${target}` : "an unknown hold"}`, async () => {
        const f = await filled();
        const hold = target ? (f.ids.get(target) ?? "") : "hold-the-line-never-gave";
        const before = f.line.snapshot().runs.map((run) => run.id);
        const owns = (owners[asker] as number[]).includes(target);
        const answer = f.line.forTask(asker).cancel(hold);
        if (!owns) {
          await expect(answer).rejects.toThrow(
            `This task has no run ${hold} in this computer's line`,
          );
          expect(f.signals).toEqual([]);
          expect(f.line.snapshot().runs.map((run) => run.id)).toEqual(before);
          return;
        }
        expect(await answer).toEqual({
          id: hold,
          state: target === 4302 ? "running" : "waiting",
          signal: "TERM",
        });
        expect(f.signals).toEqual([[target, "SIGTERM"]]);
        expect(f.line.snapshot().runs.map((run) => run.id)).toEqual(
          before.filter((id) => id !== hold),
        );
      });
});

describe("a cancelled run keeps no place", () => {
  // Rule: a waiting run its task cancelled keeps no place in the line, and its ended wrapper
  // cannot join it again, whatever order its group's end, the sampler's pass and the
  // wrapper's held claim come in. Bounded check: the sampler's pass during the signal's
  // grace, after the cancel answers, or not before the task asks again, each with and
  // without a held claim waiting: 6 orders. A task asking again with the same declaration
  // from a new group joins behind the run that joined a minute after the cancelled one, with
  // no time waited; a kept place would put it in front with its earlier wait.
  const when = ["during the grace", "after the answer", "not before the task asks again"];
  for (const passAt of when)
    for (const heldClaim of [true, false])
      it(`with the sampler's pass ${passAt}, ${heldClaim ? "with" : "without"} a held claim`, async () => {
        const f = setup([4302, 4403, 4503]);
        await f.line.forTask("A").claim({ pid: 4302, demand: small });
        const cancelled = await f.line.forTask("B").claim({ pid: 4403, demand: large });
        f.pass(60_000);
        await f.line.forTask("C").claim({ pid: 4503, demand: large });
        if (!cancelled.id) throw new Error("the run holds a place");
        const held = heldClaim
          ? f.line.forTask("B").claim({ pid: 4403, demand: large }, {})
          : undefined;
        const heldEnded = held?.then(
          () => "joined again",
          (error: Error) => error.message,
        );
        if (passAt === "during the grace") f.whenSignalled(() => f.pass());

        expect(await f.line.forTask("B").cancel(cancelled.id)).toMatchObject({
          state: "waiting",
          signal: "TERM",
        });
        // A wrapper the table still lists, as on Windows where the waiting wrapper outlives
        // the termination and asks again, reads why it may not join.
        if (heldEnded)
          expect(await heldEnded).toBe(
            passAt === "during the grace"
              ? "The run's process is not running; nothing started."
              : "This task cancelled the run while it waited in line, so it left the line; its program never started.",
          );
        if (passAt === "after the answer") f.pass();
        expect(f.line.snapshot().runs.map((run) => run.taskId)).toEqual(["A", "C"]);

        f.add(4406);
        expect(await f.line.forTask("B").claim({ pid: 4406, demand: large })).toMatchObject({
          state: "waiting",
          ahead: 1,
          ageMs: 0,
        });
        expect(f.line.snapshot().runs.map((run) => run.taskId)).toEqual(["A", "C", "B"]);
      });
});

describe("a group a termination signal does not end", () => {
  it("takes a kill signal after the grace, and says so", async () => {
    vi.useFakeTimers();
    const f = setup([4302], (_pid, signal) => signal === "SIGTERM");
    const run = await f.line.forTask("A").claim({ pid: 4302, demand: small });
    if (!run.id) throw new Error("the run holds a place");
    const answer = f.line.forTask("A").cancel(run.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(f.signals).toEqual([[4302, "SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer).toEqual({ id: run.id, state: "running", signal: "KILL" });
    expect(f.signals).toEqual([
      [4302, "SIGTERM"],
      [4302, "SIGKILL"],
    ]);
    expect(f.line.snapshot().runs).toEqual([]);
  });

  it("keeps a run whose group outlives the kill signal, and says it has not ended", async () => {
    vi.useFakeTimers();
    const f = setup([4302], () => true);
    const run = await f.line.forTask("A").claim({ pid: 4302, demand: small });
    if (!run.id) throw new Error("the run holds a place");
    const answer = f.line.forTask("A").cancel(run.id);
    const refused = expect(answer).rejects.toThrow(
      `The run ${run.id} took a kill signal and its group has not ended yet`,
    );
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(7_200);
    await refused;
    expect(f.line.snapshot().runs.map((each) => each.id)).toEqual([run.id]);
  });
});

describe("a run that ends while its cancel looks", () => {
  it("says the run already ended and signals nothing", async () => {
    let rows = [...leader(4302)];
    const listing = deferred<ProcessReading[]>();
    const signals: unknown[] = [];
    let cancelling = false;
    const line = new LoadLine({
      stateFile: join(scratchDir("load-cancel-ended-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => (cancelling ? listing.promise : rows),
      groupExists: () => true,
      stopGroup: (...signal) => signals.push(signal),
    });
    lines.push(line);
    line.observe(reading, rows);
    const run = await line.forTask("A").claim({ pid: 4302, demand: small });
    if (!run.id) throw new Error("the run holds a place");
    cancelling = true;
    const answer = line.forTask("A").cancel(run.id);
    rows = [];
    line.observe(reading, rows);
    listing.resolve(rows);
    await expect(answer).rejects.toThrow(
      `The run ${run.id} has already ended; nothing was stopped.`,
    );
    expect(signals).toEqual([]);
  });

  it("never signals a group whose number another program now leads", async () => {
    const f = setup([4302]);
    const run = await f.line.forTask("A").claim({ pid: 4302, demand: small });
    if (!run.id) throw new Error("the run holds a place");
    // The same number, led by a program born an hour later: recorded Mac ps metadata.
    const reused =
      processesFromPs(`  4301  4210  4210 0:00.02  2800 Tue Nov  3 22:25:10 2026
  4302  4301  4302 0:00.03  3100 Tue Nov  3 22:25:10 2026
`) ?? [];
    f.replace(reused);
    expect(await f.line.forTask("A").cancel(run.id)).toEqual({
      id: run.id,
      state: "running",
      signal: "none",
    });
    expect(f.signals).toEqual([]);
  });
});

// #1139: a run's group can be left holding only zombies, exited processes whose parent
// outside the group never reaps them. Signal zero reads such a group as living (a Mac
// answers EPERM, Linux success), a Mac refuses any other signal to it with EPERM, and no
// signal ends it, so the cancel took a kill signal and then refused, keeping the run.
// Rule: a cancel signals a run's group only while a process in it lives, and the run leaves
// the line once none does, whether exited processes stay in the group or not.
// The kernel stand-in answers signals as the reproduction recorded on a Mac and on Linux;
// rows are recorded Mac ps metadata in that reproduction's shape: the wrapper 8290 leads
// nothing, its program leads group 8291, and the keeper 8288 outside the group started the
// group's other processes and never reaps them.
describe("a group left holding only exited processes (#1139)", () => {
  type Kernel = "mac" | "linux";
  const rows = (text: string) => processesFromPs(text) ?? [];
  const caller = rows(`  8290  8280  8280 0:00.02  2800 Sun Dec 13 11:28:26 2026 S
  8288  8280  8280 0:00.01  4096 Sun Dec 13 11:28:25 2026 S`);
  const leaders = {
    absent: [],
    living: rows("  8291  8290  8291 0:00.03 16064 Sun Dec 13 11:28:27 2026 S"),
    exited: rows("  8291  8290  8291 0:00.00     0 Sun Dec 13 11:28:27 2026 Z"),
  };
  const living = rows(`  8294  8288  8291 0:00.03 16064 Sun Dec 13 11:28:27 2026 S
  8295  8288  8291 0:00.01  7980 Sun Dec 13 11:28:28 2026 S`);
  const exited = rows(`  8297  8288  8291 0:00.00     0 Sun Dec 13 11:28:28 2026 Z
  8298  8288  8291 0:00.00     0 Sun Dec 13 11:28:29 2026 Z`);

  function kernel(on: Kernel, start: ProcessReading[]) {
    let table = start;
    const signals: [number, Signal][] = [];
    const inGroup = (group: number) => table.filter((row) => row.group === group);
    const line = new LoadLine({
      stateFile: join(scratchDir("load-cancel-zombies-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => table,
      groupExists: (group) => inGroup(group).length > 0,
      stopGroup: (group, signal) => {
        const members = inGroup(group);
        if (!members.length) return;
        if (on === "mac" && members.every((row) => row.exited))
          throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        signals.push([group, signal]);
        // A signalled process dies; the wrapper reaps its program, the keeper reaps nothing.
        table = table.flatMap((row) =>
          row.group !== group || row.exited
            ? [row]
            : row.parent === 8288
              ? [{ ...row, exited: true }]
              : [],
        );
      },
    });
    lines.push(line);
    return { line, signals, replace: (next: ProcessReading[]) => (table = next) };
  }

  async function cancelled(
    on: Kernel,
    leader: keyof typeof leaders,
    [kept, zombies]: [number, number],
  ) {
    vi.useFakeTimers();
    const f = kernel(on, [...caller, ...leaders.living]);
    f.line.observe(reading, [...caller, ...leaders.living]);
    const run = await f.line.forTask("A").claim({ pid: 8291, demand: small });
    if (!run.id) throw new Error("the run holds a place");
    // The table changes after the sampler's pass, as when the program ends between passes.
    f.replace([
      ...caller,
      ...leaders[leader],
      ...living.slice(0, kept),
      ...exited.slice(0, zombies),
    ]);
    const answer = f.line.forTask("A").cancel(run.id);
    const settled = answer.then(
      (value) => value,
      (error: Error) => error.message,
    );
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(7_500);
    return { run, answer: await settled, signals: f.signals, line: f.line };
  }

  const groups: [living: number, exited: number][] = [
    [0, 0],
    [1, 0],
    [0, 1],
    [2, 0],
    [1, 1],
    [0, 2],
  ];
  it("signals a group only while a process in it lives, and the run leaves, on a Mac and on Linux", async () => {
    let cases = 0;
    for (const on of ["mac", "linux"] as const)
      for (const leader of Object.keys(leaders) as (keyof typeof leaders)[])
        for (const group of groups) {
          const named = `${on}, ${leader} leader, ${group[0]} living and ${group[1]} exited`;
          const lives = leader === "living" || group[0] > 0;
          const { run, answer, signals, line } = await cancelled(on, leader, group);
          expect(answer, named).toEqual({
            id: run.id,
            state: "running",
            signal: lives ? "TERM" : "none",
          });
          expect(signals, named).toEqual(lives ? [[8291, "SIGTERM"]] : []);
          expect(line.snapshot().runs, named).toEqual([]);
          vi.useRealTimers();
          cases++;
        }
    expect(cases).toBe(36);
  });

  it("still refuses a group a Mac will not signal while a process in it lives", async () => {
    // Another user's living process in the group answers EPERM too; that one still runs.
    const theirs = rows("  8299     1  8291 0:00.01  2048 Sun Dec 13 11:28:30 2026 S");
    const line = new LoadLine({
      stateFile: join(scratchDir("load-cancel-theirs-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => [...caller, ...leaders.exited, ...exited, ...theirs],
      groupExists: () => true,
      stopGroup: () => {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      },
    });
    lines.push(line);
    line.observe(reading, [...caller, ...leaders.living]);
    const mine = await line.forTask("A").claim({ pid: 8291, demand: small });
    if (!mine.id) throw new Error("the run holds a place");
    await expect(line.forTask("A").cancel(mine.id)).rejects.toThrow("kill EPERM");
    expect(line.snapshot().runs.map((each) => each.id)).toEqual([mine.id]);
  });
});

/**
 * #2982: cancel ends every living program a run started outside its process group while sparing
 * unrelated processes, process 1 and below, app groups, other tasks' runs, reused PIDs/groups,
 * and shared VM or container runtimes and their subtrees.
 */
describe("programs a cancelled run started outside its group (#2982)", () => {
  const born = "Tue Nov  3 21:25:10 2026";
  const later = "Tue Nov  3 21:31:44 2026";
  const ownWrite: Writes = { inside: true, outside: false };
  const sharedWrite: Writes = { inside: false, outside: true };
  const eperm = () => Object.assign(new Error("EPERM"), { code: "EPERM" });
  const p = (pid: number, parent: number, group = pid, started = born): ProcessReading => {
    const [row] = processesFromPs(`  ${pid}  ${parent}  ${group} 0:00.03  3100 ${started}\n`) ?? [];
    if (!row) throw new Error("the row reads as ps writes it");
    return row;
  };
  const tree = (...specs: [number, number, number?, string?][]) => [
    ...leader(4302),
    ...specs.map(([pid, par, grp = pid, s = born]) => p(pid, par, grp, s)),
  ];
  const nm = (spec: string) =>
    new Map(spec.split(" ").map((e) => [Number(e.split(":")[0]), e.split(":")[1] ?? ""] as const));
  const overOnDisk = (file: string) => {
    try {
      return readFileSync(file, "utf8").includes('"over":true');
    } catch {
      return false;
    }
  };
  const sh = (pid: number, name = "dockerd") => ({ pid, name });
  const ok = (
    f: { id: string },
    signal: "TERM" | "KILL" | "none",
    shared?: { pid: number; name: string }[],
    state: "running" | "waiting" = "running",
    directKill?: true,
  ): LoadCancel => ({
    id: f.id,
    state,
    signal,
    ...(directKill ? { directKill } : {}),
    ...(shared ? { shared } : {}),
  });
  const dk = (x: { id: string }, s?: { pid: number; name: string }[]) =>
    ok(x, "KILL", s, "running", true);
  const checkExecDuringRead = async (
    spyPlatform: "linux" | "darwin",
    rows: ProcessReading[],
    initNames: string,
    execPid: number,
    shared?: { pid: number; name: string }[],
  ) => {
    let names = nm(initNames);
    const f = await cancelling(rows, undefined, {
      spyPlatform,
      names: () => names,
      runtimeWrites: async (pid) => {
        if (pid !== 5003) return sharedWrite;
        names = new Map(names).set(execPid, "dockerd");
        return ownWrite;
      },
    });
    checkRes(f, await runCancel(f, 400), ok(f, "TERM", shared), ["4302:SIGTERM"], ["5003:SIGTERM"]);
  };

  it("finds exactly the ones it started, in every tree of four programs", () => {
    // Bounded check: 4 programs under init, run leader or earlier (9,720 trees x 2 row orders = 19,440 cases).
    const [run, pids, kinds] = [4302, [5001, 5002, 5003, 5004], ["run", "own", "other"] as const];
    type Placed = { pid: number; parent: number; kind: (typeof kinds)[number] };
    const trees = pids.reduce<Placed[][]>(
      (acc, pid, at) =>
        acc.flatMap((t) =>
          [1, run, ...pids.slice(0, at)].flatMap((parent) =>
            kinds.map((kind) => [...t, { pid, parent, kind }]),
          ),
        ),
      [[]],
    );
    expect(trees).toHaveLength(9_720);
    const row = new Map(
      [1, run, ...pids].flatMap((par) =>
        pids.flatMap((pid) => [run, pid].map((g) => [`${pid} ${par} ${g}`, p(pid, par, g)])),
      ) as [string, ProcessReading][],
    );
    const top = p(run, 4301, run);
    const wrong: string[] = [];
    for (const t of trees) {
      const at = new Map(t.map((e) => [e.pid, e]));
      const started = (e: Placed): boolean =>
        e.kind !== "other" &&
        (at.get(e.parent)
          ? at.get(e.parent)?.kind === "run" || started(at.get(e.parent) as Placed)
          : e.parent === run);
      const expected = t.filter((e) => e.kind !== "run" && started(e)).map((e) => e.pid);
      const rows = t.map(
        ({ pid, parent, kind }) =>
          row.get(`${pid} ${parent} ${kind === "run" ? run : pid}`) as ProcessReading,
      );
      const others = new Set(t.flatMap((e) => (e.kind === "other" ? [e.pid] : [])));
      for (const listed of [[top, ...rows], [...rows].reverse().concat(top)]) {
        const found = startedOutside(run, listed, others).map((e) => e.pid);
        if (String(found.sort()) !== String(expected)) wrong.push(JSON.stringify({ t, found }));
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  });

  type Snap = { rows: ProcessReading[] | null; names?: ReadonlyMap<number, string> };
  type CancelExtra = {
    owners?: ConstructorParameters<typeof LoadLine>[0]["owners"];
    groupSurvives?: (signal: Signal) => boolean;
    names?: string | (() => ReadonlyMap<number, string> | undefined);
    processes?: () => Promise<ProcessReading[] | null>;
    cancelPass?: () => Promise<Snap>;
    runtimeWrites?: Writes | ((pid: number) => Promise<Writes>);
    onRead?: (stateFile: string) => void;
    onStopGroup?: (group: number, signal: Signal) => void;
    spyPlatform?: "linux" | "darwin" | "win32";
    useRealTimers?: boolean;
    stateFile?: string;
  };
  async function cancelling(
    rows: ProcessReading[],
    survives: (pid: number, signal: Signal) => boolean = () => false,
    extra: CancelExtra = {},
  ) {
    if (!extra.useRealTimers) vi.useFakeTimers();
    const stateFile = extra.stateFile ?? join(scratchDir("load-cancel-"), "holds.json");
    const table = { rows: rows as ProcessReading[] | null };
    const [signals, groupSignals]: [[number, Signal][], [number, Signal][]] = [[], []];
    const ended = new Set<number>();
    const end = (gone: (r: ProcessReading) => boolean) => {
      table.rows = table.rows?.filter((r) => !gone(r)) ?? null;
    };
    const getNames =
      typeof extra.names === "string" ? () => nm(extra.names as string) : extra.names;
    const rw = extra.runtimeWrites;
    const runtimeWrites = typeof rw === "function" ? rw : rw ? async () => rw : undefined;
    if (extra.spyPlatform) {
      vi.spyOn(platform, "hostPlatform").mockReturnValue(extra.spyPlatform);
      vi.spyOn(processResources, "readProcesses").mockImplementation(async () => table.rows);
      if (extra.spyPlatform === "darwin")
        vi.spyOn(openFiles, "macCancelPass").mockImplementation(async () => ({
          rows: table.rows,
          names: new Map(getNames?.()),
        }));
      else {
        const pass = async () => ({
          rows: table.rows,
          ...(getNames ? { names: new Map(getNames()) } : {}),
          began: 0,
          ended: 0,
          beganWall: 0,
        });
        vi.spyOn(processResources, "readProcessPass").mockImplementation(pass);
      }
    }
    const readRows = async () => {
      extra.onRead?.(stateFile);
      return table.rows;
    };
    const passOpt = extra.spyPlatform
      ? {}
      : {
          processes: extra.processes ?? readRows,
          cancelPass:
            extra.cancelPass ??
            (getNames ? async () => ({ rows: await readRows(), names: getNames() }) : undefined),
        };
    const line = new LoadLine({
      stateFile,
      now: () => 0,
      wallClock: () => 0,
      owners: extra.owners,
      runtimeWrites,
      ...passOpt,
      groupExists: (g) =>
        extra.spyPlatform ? (table.rows?.some((r) => r.group === g) ?? false) : !ended.has(g),
      stopGroup: (g, s) => {
        groupSignals.push([g, s]);
        extra.onStopGroup?.(g, s);
        if (extra.groupSurvives?.(s)) return;
        ended.add(g);
        end((r) => r.group === g);
      },
      stopOutside: (pid, s) => {
        signals.push([pid, s]);
        if (!survives(pid, s)) end((r) => r.pid === pid);
      },
    });
    lines.push(line);
    line.observe(reading, table.rows);
    const id = extra.stateFile
      ? (line.snapshot().runs[0]?.id ?? "")
      : ((await line.forTask("A").claim({ pid: 4302, demand: small })).id ?? "");
    if (!id) throw new Error("the run holds a place");
    return { line, id, signals, groupSignals, table, stateFile };
  }
  const [B, LOAD] = [
    [4303, 4302, 4302] as [number, number, number],
    "4302:infinitary-load 4303:bash",
  ];
  const adv = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const sigs = (list: [number, Signal][]) => list.map(([pid, s]) => `${pid}:${s}`);
  const runCancel = async (
    f: { line: LoadLine; id: string },
    ms = 200,
    afterSave?: () => Promise<void> | void,
  ) => {
    const ans = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await afterSave?.();
    await adv(ms);
    return ans;
  };
  const failCancel = async (
    f: { line: LoadLine; id: string },
    msg: string,
    ms = 200,
    afterSave?: () => Promise<void> | void,
  ) => {
    const refused = expect(f.line.forTask("A").cancel(f.id)).rejects.toThrow(msg);
    await overSaved(f.line);
    await afterSave?.();
    await adv(ms);
    await refused;
  };
  const checkRes = (
    f: { groupSignals: [number, Signal][]; signals: [number, Signal][] },
    ans: LoadCancel,
    want: LoadCancel,
    g: readonly string[],
    s: readonly string[] = [],
  ) => expect([ans, sigs(f.groupSignals), sigs(f.signals)]).toEqual([want, [...g], [...s]]);

  it("asks each living one to end and leaves another task's run below it alone", async () => {
    const r = tree(
      [5001, 4302],
      [5002, 5001, 5001],
      [5003, 5001, 5003, `${born} Z`],
      [5101, 4302],
      [5102, 5101],
      [4403, 5001],
      [4404, 4403],
      [6001, 1],
    );
    const f = await cancelling(r);
    await f.line.forTask("B").claim({ pid: 4403, demand: large });
    const want = ["5001:SIGTERM", "5002:SIGTERM", "5101:SIGTERM", "5102:SIGTERM"];
    expect([
      await runCancel(f),
      sigs(f.signals).sort(),
      f.line.snapshot().runs.map((x) => x.taskId),
    ]).toEqual([ok(f, "TERM"), want, ["B"]]);
  });
  it("leaves the app's own process groups alone and refuses process 1 and below", async () => {
    const rows = [p(4210, 1), ...tree([5001, 4302], [7001, 1], [7002, 4302, 7001], [7003, 7002])];
    const shells = (g: number) => (g === 4210 ? { owner: "A", shellEnded: false } : undefined);
    const f = await cancelling(rows, undefined, { owners: { app: 7001, shells } });
    checkRes(f, await runCancel(f), dk(f), ["4302:SIGKILL"], ["5001:SIGTERM"]);
    // A normal detached payload under app -> shell -> wrapper -> supervisor stops at the run boundary.
    const nested = [p(7001, 1), p(4210, 7001), p(4301, 4210), p(4302, 4301), p(5001, 4302)];
    const f2 = await cancelling(nested, undefined, { owners: { app: 7001, shells } });
    checkRes(f2, await runCancel(f2), ok(f2, "TERM"), ["4302:SIGTERM"], ["5001:SIGTERM"]);
    for (const pid of [1, 0])
      expect(() => stopOutside(pid, "SIGTERM", () => undefined)).toThrow(
        `Process ${pid} is no run's, so it takes no signal.`,
      );
  });
  it("kills what is left after the grace, a program started meanwhile included", async () => {
    const f = await cancelling(tree([5001, 4302]), (_, s) => s === "SIGTERM");
    const ans = await runCancel(f, 400, async () => {
      await adv(1_000);
      f.table.rows?.push(p(5103, 5001));
      await adv(3_900);
      expect(sigs(f.signals)).toEqual(["5001:SIGTERM", "5103:SIGTERM"]);
    });
    const killed = ["5001:SIGKILL", "5103:SIGKILL"];
    expect([ans, sigs(f.signals.slice(2))]).toEqual([ok(f, "KILL"), killed]);
  });
  it("never signals a program that took the number of one it found", async () => {
    const f = await cancelling(tree([5001, 4302]), () => true);
    const ans = await runCancel(f, 6_500, async () => {
      await adv(1_000);
      f.table.rows = [p(5001, 1, 5001, later)];
    });
    expect([ans, sigs(f.signals)]).toEqual([ok(f, "TERM"), ["5001:SIGTERM"]]);
  });
  it("names the ones it could not see end, and kills none it cannot check", async () => {
    const f = await cancelling(tree([5001, 4302]), () => true);
    const msg = `The run ${f.id} left the line, but programs it started outside its group did not end: process 5001.`;
    await failCancel(f, msg, 7_500, () => {
      f.table.rows = null;
    });
    expect([sigs(f.signals), f.line.snapshot().runs]).toEqual([["5001:SIGTERM"], []]);
  });
  it("re-reads after the disk save so a number that changed hands during the save takes no signal", async () => {
    const cases = [
      [[p(4302, 1, 4302, later), p(5201, 4302, 5201, later)], "none", []],
      [tree([5001, 1, 5001, later]), "TERM", ["4302:SIGTERM"]],
    ] as const;
    for (const [swapped, sig, groupSigs] of cases) {
      const f = await cancelling(tree([5001, 4302]), undefined, {
        onRead: (file) => {
          if (overOnDisk(file)) f.table.rows = [...swapped];
        },
      });
      checkRes(f, await runCancel(f), ok(f, sig), groupSigs);
    }
  });
  it("restores the prior hold on a pre-signal post-save refusal and keeps cancel exclusive", async () => {
    const f = await cancelling(leader(4302), undefined, {
      onRead: (file) => {
        if (overOnDisk(file)) f.table.rows = null;
      },
    });
    await failCancel(f, "This computer's process list could not be read");
    await f.line.written();
    expect(readFileSync(f.stateFile, "utf8")).not.toContain('"over":true');
    f.table.rows = leader(4302);
    const idA = (await f.line.forTask("A").claim({ pid: 4302, demand: small })).id;
    expect([f.groupSignals, idA]).toEqual([[], f.id]);

    const gate = deferred<Snap>();
    let calls = 0;
    const f2 = await cancelling(leader(4302), undefined, {
      cancelPass: async () => (++calls === 1 ? { rows: f2.table.rows } : gate.promise),
    });
    await failCancel(f2, "This computer's process list could not be read", 200, async () => {
      await adv(50);
      await expect(f2.line.forTask("A").cancel(f2.id)).rejects.toThrow("already being cancelled");
      expect((await f2.line.forTask("A").claim({ pid: 4302, demand: small })).id).toBe(f2.id);
      gate.resolve({ rows: null });
    });
    expect(f2.groupSignals).toEqual([]);
  });
  it("stops following the run's group number once the group has ended", async () => {
    const f = await cancelling(tree([5001, 4302]), (_, s) => s === "SIGTERM");
    const ans = await runCancel(f, 6_000, async () => {
      await adv(1_000);
      f.table.rows?.push(p(4302, 1, 4302, later), p(5201, 4302, 5201, later));
    });
    expect([ans, sigs(f.signals)]).toEqual([ok(f, "KILL"), ["5001:SIGTERM", "5001:SIGKILL"]]);
  });
  it("checks startedOutside options across group states, leader births, and skipped subtrees in both row orders", () => {
    const known = [p(5001, 4302), p(5010, 4302), p(5011, 5010), p(5012, 5010, 4302), p(5013, 5012)];
    for (const groupLives of [true, false])
      for (const ls of ["born", "later", "absent"] as const) {
        const top =
          ls === "born" ? [p(4302, 4301, 4302)] : ls === "later" ? [p(4302, 1, 4302, later)] : [];
        const base = [
          ...top,
          p(4399, ls === "absent" ? 1 : 4302, 4302, later),
          p(5202, 4399, 5202, later),
          ...known,
        ];
        const expected = groupLives && ls !== "later" ? [5001, 5202] : [5001];
        const opt = { started: born, groupLives, skip: new Set([5010]) };
        for (const ordered of [base, [...base].reverse()]) {
          const got = startedOutside(4302, ordered, new Set(), known, opt).map((r) => r.pid);
          expect(got.sort((a, b) => a - b)).toEqual(expected);
        }
      }
  });

  it("never escalates SIGKILL to a replaced or unreadable group leader", async () => {
    const f = await cancelling(leader(4302), undefined, { groupSurvives: () => true });
    const ans = await runCancel(f, 6_000, async () => {
      await adv(1_000);
      f.table.rows = [p(4302, 1, 4302, later)];
    });
    checkRes(f, ans, ok(f, "TERM"), ["4302:SIGTERM"]);
    const f2 = await cancelling(leader(4302), undefined, { groupSurvives: () => true });
    await failCancel(f2, "took no kill signal", 7_000, async () => {
      await adv(1_000);
      f2.table.rows = null;
    });
    expect(sigs(f2.groupSignals)).toEqual(["4302:SIGTERM"]);
    // Table omits the group while groupExists still reports it alive -> signals through KILL and rethrows EPERM.
    const f3 = await cancelling(leader(4302), undefined, { groupSurvives: (s) => s === "SIGTERM" });
    f3.table.rows = [];
    checkRes(f3, await runCancel(f3, 6_000), ok(f3, "KILL"), ["4302:SIGTERM", "4302:SIGKILL"]);
    const f4 = await cancelling(leader(4302), undefined, {
      onStopGroup: () => {
        throw eperm();
      },
    });
    f4.table.rows = [];
    await failCancel(f4, "EPERM");
  });
  it("names outside survivors when the group itself outlives its kill", async () => {
    const f = await cancelling(tree([5001, 4302]), () => true, { groupSurvives: () => true });
    const msg = `The run ${f.id} took a kill signal and its group has not ended yet. Programs it started outside its group are still running too: process 5001. Run infinitary-load-axi again to see whether it left the line.`;
    await failCancel(f, msg, 7_500);
  });
  it("states in cancel help and answer which programs cancel reaches and which may still run", async () => {
    let payload: LoadCancel = ok({ id: "run-1" }, "TERM", [sh(5001)]);
    const cli = loadAxi("9.9.9-test", async () => ({
      call: async (_, op) => ({
        kind: "answer",
        answer: { data: op === "load.cancel" ? payload : {} },
      }),
    }));
    const help = commandHelpAnswer(cli, "cancel", false);
    const helpNeed = [
      "still tied to the run",
      "shared virtual machine or container runtime",
      "killed directly",
      "on a Mac a detached server whose starter ended",
      "on Linux one orphaned after the run's own program ended",
    ];
    for (const text of helpNeed) expect(help).toContain(text);
    const cancel = await answerTaskAxiCommand(cli, ["cancel", "run-1"]);
    expect(cancel?.exitCode).toBe(0);
    const outNeed = [
      "left[1]: 5001",
      "Left shared runtime still running: dockerd (process 5001).",
      "A cancel reaches only programs still tied to the run:",
    ];
    for (const text of outNeed) expect(cancel?.stdout).toContain(text);
    payload = ok({ id: "run-1" }, "KILL", [sh(5001)], "running", true);
    const direct = await answerTaskAxiCommand(cli, ["cancel", "run-1"]);
    expect(direct?.stdout).toContain("without a group termination signal");
    expect(direct?.stdout).not.toContain("5 seconds after the termination signal");
  });
  it("revalidates group, outside births, same-named replacements, and membership after delayed runtime reads", async () => {
    // Subcase A (same-named outside replacement) & B (replaced group leader keeping known 5001).
    for (const [initRows, initNames, nextRows, wantSigs, wantGroup] of [
      [
        tree(B, [5001, 4303], [5003, 4303]),
        `${LOAD} 5001:qemu-system-x86_64 5003:qemu-system-x86_64`,
        tree(B, [5001, 1, 5001, later], [5003, 4303]),
        ["5003:SIGTERM"],
        ["4302:SIGTERM"],
      ],
      [
        tree([5001, 4302], [5003, 4302]),
        "4302:infinitary-load 5001:sleep 5003:qemu-system-x86_64",
        [p(4302, 1, 4302, later), p(5001, 1, 5001, born)],
        ["5001:SIGTERM"],
        [],
      ],
    ] as const) {
      const gate = deferred<Writes>();
      const f = await cancelling([...initRows], undefined, {
        names: initNames,
        runtimeWrites: async (pid) => (pid === 5003 ? gate.promise : ownWrite),
      });
      const ans = await runCancel(f, 300, async () => {
        await adv(100);
        f.table.rows = [...nextRows];
        gate.resolve(ownWrite);
      });
      checkRes(f, ans, ok(f, "TERM"), wantGroup, wantSigs);
    }
    // Subcase C (runtime joins run group during delayed read) & D (joins during grace before KILL).
    for (const isGrace of [false, true]) {
      const gate = deferred<Writes>();
      const n = nm(isGrace ? LOAD : `${LOAD} 5003:qemu-system-x86_64`);
      const f = await cancelling(isGrace ? tree(B) : tree(B, [5003, 4303]), undefined, {
        groupSurvives: isGrace ? (s) => s === "SIGTERM" : undefined,
        names: () => n,
        runtimeWrites: async (pid) => (!isGrace && pid === 5003 ? gate.promise : sharedWrite),
      });
      const ans = await runCancel(f, isGrace ? 6_000 : 300, async () => {
        await adv(isGrace ? 1_000 : 100);
        const r = [4304, 4303, 4302, later] as [number, number, number, string];
        f.table.rows = isGrace ? tree(B, r) : tree(B, r, [5003, 4303]);
        n.set(4304, "dockerd");
        if (!isGrace) gate.resolve(ownWrite);
      });
      expect([ans, sigs(f.groupSignals)]).toEqual([
        ok(f, isGrace ? "KILL" : "TERM"),
        isGrace ? ["4302:SIGTERM", "4302:SIGKILL"] : ["4302:SIGTERM"],
      ]);
    }
  });

  it("reclassifies outside targets after a delayed EPERM group refusal on both TERM and KILL", async () => {
    for (const phase of ["SIGTERM", "SIGKILL"] as const) {
      const gate = deferred<ProcessReading[] | null>();
      let refused = false;
      let names = nm("4302:infinitary-load 5001:sleep 5002:sh");
      const rows = tree([5001, 4302], [5002, 4302]);
      const f = await cancelling(rows, (_, s) => phase === "SIGKILL" && s === "SIGTERM", {
        processes: async () => (refused ? gate.promise : f.table.rows),
        cancelPass: async () => ({ rows: f.table.rows, names: new Map(names) }),
        runtimeWrites: sharedWrite,
        groupSurvives: () => true,
        onStopGroup: (_, s) => {
          if (s !== phase) return;
          refused = true;
          throw eperm();
        },
      });
      const ans = await runCancel(f, 400, async () => {
        await adv(phase === "SIGTERM" ? 50 : 5_200);
        expect(refused).toBe(true);
        const z = p(4302, 4301, 4302, `${born} Z`);
        f.table.rows = [z, p(5001, 1, 5001, later), p(5002, 1, 5002, born)];
        names = nm("4302:infinitary-load 5001:sleep 5002:dockerd");
        gate.resolve(f.table.rows);
      });
      const isT = phase === "SIGTERM";
      expect([ans, sigs(f.signals).sort()]).toEqual([
        ok(f, isT ? "none" : "TERM", [sh(5002)]),
        isT ? [] : ["5001:SIGTERM", "5002:SIGTERM"],
      ]);
    }
  });
  it("leaves a shared virtual machine or container runtime and its children running, and names it", async () => {
    const rows = tree(B, [5001, 4303], [5002, 5001], [5003, 4303], [5004, 4303], [5005, 4303]);
    const rw = async (pid: number) =>
      pid === 5001
        ? sharedWrite
        : pid === 5003 || pid === 5005
          ? ownWrite
          : { inside: false, outside: false };
    const f = await cancelling(rows, undefined, {
      names: `${LOAD} 5001:dockerd 5002:containerd-shim 5003:qemu-system-x86_64 5004:postgres 5005:virtiofsd`,
      runtimeWrites: rw,
    });
    expect([await runCancel(f), sigs(f.signals).sort()]).toEqual([
      ok(f, "TERM", [sh(5001), sh(5005, "virtiofsd")]),
      ["5003:SIGTERM", "5004:SIGTERM"],
    ]);
    const macPass = parseMacCancelPass(
      `  5001  4303  5001 S   ${born} /Applications/Docker.app/Contents/MacOS/com.docker.backend\n  5002  4303  5002 S   ${born} /usr/local/bin/vfkit\n  5003  4303  5003 S   ${born} /Applications/Docker.app/Contents/MacOS/Docker Desktop\n  5004  4303  5004 Z   ${born} (defunct)`,
    );
    expect([5001, 5002, 5003].map((id) => macPass?.names.get(id))).toEqual([
      "com.docker.backend",
      "vfkit",
      "Docker Desktop",
    ]);
    expect(macPass?.rows.find((r) => r.pid === 5001)).toMatchObject({
      pid: 5001,
      parent: 4303,
      group: 5001,
      started: born,
    });
    expect(macPass?.rows.find((r) => r.pid === 5004)?.exited).toBe(true);
    const lsof =
      "p5001\nf6\nau\ntREG\nn/tmp/task/disk.img\nf7\nar\ntREG\nn/etc/hosts\nf8\naw\ntBLK\nn/dev/disk9\np9999\nf6\naw\ntREG\nn/other/disk.img\n";
    expect(writtenFilesFromLsof(lsof, 5001)).toEqual(["/tmp/task/disk.img", "/dev/disk9"]);
  });
  it("ends a shared runtime inside the run's own group while leaving one outside it running", async () => {
    const mk = (rows: ProcessReading[], names: string, extra?: CancelExtra) =>
      cancelling(rows, undefined, { names, runtimeWrites: sharedWrite, ...extra });
    const f = await mk(
      tree(B, [5001, 4303], [5002, 4303]),
      "4302:infinitary-load 4303:qemu-system-x86_64 5001:dockerd 5002:sleep",
    );
    checkRes(f, await runCancel(f), ok(f, "TERM", [sh(5001)]), ["4302:SIGTERM"], ["5002:SIGTERM"]);
    const f2 = await mk(tree(B), "4302:infinitary-load 4303:limactl");
    checkRes(f2, await runCancel(f2), ok(f2, "TERM"), ["4302:SIGTERM"]);
    // Outside shared runtime joins run group during file read and ends in broadcast -> not reported surviving.
    const f3 = await mk(tree(B, [5001, 4303]), `${LOAD} 5001:dockerd`, {
      runtimeWrites: async () => {
        f3.table.rows = tree(B, [5001, 4303, 4302]);
        return sharedWrite;
      },
    });
    checkRes(f3, await runCancel(f3, 400), ok(f3, "TERM"), ["4302:SIGTERM"]);
    // Direct detached shared payload skips group SIGTERM (avoiding supervisor relay) and ends supervisor via SIGKILL.
    const f4 = await mk(tree([5001, 4302]), "4302:infinitary-load 5001:dockerd");
    checkRes(f4, await runCancel(f4, 400), dk(f4, [sh(5001)]), ["4302:SIGKILL"]);
    // Omitted supervisor (groupLives true) with detached direct payload: shared, unnamed, or protected group -> skips TERM.
    for (const [kind, names, ws] of [
      ["shared", "5001:dockerd", [sh(5001)]],
      ["unnamed", "", undefined],
      ["protected", "5001:sleep", undefined],
    ] as const) {
      const f6 = await mk(tree([5001, 4302]), names, { groupSurvives: (s) => s !== "SIGKILL" });
      if (kind === "protected") await f6.line.forTask("B").claim({ pid: 5001, demand: small });
      f6.table.rows = [p(5001, 4302, 5001, born)];
      checkRes(f6, await runCancel(f6, 6_000), dk(f6, ws ? [...ws] : undefined), ["4302:SIGKILL"]);
    }
    // Omitted fresh row after shared file check retains the relay veto until safely reclassified.
    const f7 = await mk(tree([5001, 4302]), "4302:infinitary-load 5001:dockerd", {
      groupSurvives: (s) => s !== "SIGKILL",
      runtimeWrites: async () => {
        f7.table.rows = [];
        return sharedWrite;
      },
      onStopGroup: () => {
        f7.table.rows = [p(5001, 4302, 5001, born)];
      },
    });
    checkRes(f7, await runCancel(f7, 6_000), dk(f7, [sh(5001)]), ["4302:SIGKILL"]);
    // Saved launch identity (exact and Mac `utc:` receipt) with omitted supervisor tracks, escalates, and reports survivors; wrong birth or bare parent does not.
    const [w, day, mo, y, t] = new Date(Date.parse(born)).toUTCString().split(/[, ]+/);
    const utcBorn = `utc:${w} ${mo} ${String(Number(day)).padStart(2, " ")} ${t} ${y}`;
    const [sNames, dNames] = [
      "4302:infinitary-load 5001:sleep",
      "4302:infinitary-load 5001:dockerd",
    ];
    const f8Cases = [
      ["rcpt", (_: number, s: Signal) => s === "SIGTERM", born, sNames],
      ["rcpt", () => true, born, sNames],
      ["utc", (_: number, s: Signal) => s === "SIGTERM", born, sNames],
      ["utc", () => true, later, sNames],
      ["utc-sh", () => false, born, dNames],
      ["bare", () => true, born, sNames],
    ] as const;
    for (const [mode, surv, stamp, names] of f8Cases) {
      const opt = {
        names,
        runtimeWrites: sharedWrite,
        groupSurvives: (s: Signal) => s !== "SIGKILL",
      };
      let f8 = await cancelling(tree([5001, 4302, 4302]), surv, opt);
      if (mode === "rcpt")
        await f8.line
          .forTask("A")
          .receipt({ hold: f8.id, pid: 4302, payload: 5001, started: born });
      else if (mode.startsWith("utc")) {
        await f8.line.written();
        const saved = JSON.parse(readFileSync(f8.stateFile, "utf8")) as Record<string, unknown>[];
        if (saved[0]) saved[0].launch = { pid: 5001, started: utcBorn };
        writeFileSync(f8.stateFile, JSON.stringify(saved));
        f8 = await cancelling(tree([5001, 4302]), surv, { ...opt, stateFile: f8.stateFile });
      }
      f8.table.rows = [p(5001, 4302, 5001, stamp)];
      const tracked = (mode === "rcpt" || mode === "utc") && stamp === born;
      if (tracked && surv(5001, "SIGKILL"))
        await failCancel(f8, "outside its group did not end: process 5001", 8_000);
      else
        expect(await runCancel(f8, 6_000)).toEqual(
          mode === "utc-sh" ? dk(f8, [sh(5001)]) : ok(f8, "KILL"),
        );
      expect(sigs(f8.signals)).toEqual(tracked ? ["5001:SIGTERM", "5001:SIGKILL"] : []);
    }
    // Unreadable post-signal table reports inability to confirm survival instead of stale pre-signal rows.
    const f5 = await mk(tree(B, [5001, 4303]), `${LOAD} 5001:dockerd`, {
      onStopGroup: () => {
        f5.table.rows = null;
      },
    });
    const unconf = "could not be read afterward to confirm whether spared shared runtime";
    await failCancel(f5, unconf, 400);
    expect(f5.line.snapshot().runs).toEqual([]);
  });
  it("preserves Windows job cancellation when the production pass carries no process names", async () => {
    const f = await cancelling([...leader(4302), ...leader(4403)], undefined, {
      spyPlatform: "win32",
      useRealTimers: true,
    });
    const w = await f.line.forTask("B").claim({ pid: 4403, demand: large });
    if (!w.id) throw new Error("waitingRun holds a place");
    const wantW = ok({ id: w.id }, "TERM", undefined, "waiting");
    const got = [await f.line.forTask("B").cancel(w.id), await f.line.forTask("A").cancel(f.id)];
    expect([...got, sigs(f.groupSignals), f.signals]).toEqual([
      wantW,
      ok(f, "TERM"),
      ["4403:SIGTERM", "4302:SIGTERM"],
      [],
    ]);
  });
  const shNames = `${LOAD} 5001:sh 5002:sleep 5003:qemu-system-x86_64`;
  const shRows = () => tree(B, [5001, 4303], [5002, 5001], [5003, 4303]);
  it("reclassifies a changed outside ancestor before signalling its child in either outside or run-group placement", async () => {
    await checkExecDuringRead("linux", shRows(), shNames, 5001, [sh(5001)]);
    const gRows = tree(B, [5001, 4303], [5002, 5001, 4302], [5004, 5002], [5003, 4303]);
    const gNames = `${LOAD} 5001:sh 5002:helper 5004:sleep 5003:qemu-system-x86_64`;
    await checkExecDuringRead("linux", gRows, gNames, 5001, [sh(5001)]);
  });
  it("uses one consistent Mac cancel snapshot after slow runtime file reads so an outside exec'd runtime takes no signal while an in-group one ends with the group", async () => {
    await checkExecDuringRead("darwin", shRows(), shNames, 5001, [sh(5001)]);
    const inNames = "4302:infinitary-load 4303:sh 5003:qemu-system-x86_64";
    await checkExecDuringRead("darwin", tree(B, [5003, 4303]), inNames, 4303);
  });
  it("keeps observed shared-runtime descendants protected after reparenting without protecting recycled PIDs", async () => {
    const baseNames = `${LOAD} 5001:dockerd 5002:containerd-shim 5003:sleep 5004:sleep`;
    const baseRows = tree(B, [5001, 4303], [5002, 5001], [5003, 5002]);
    // Subcase A: 5002 exits; 5003 reparents to init keeping born -> excluded across TERM and KILL.
    const fA = await cancelling([...baseRows, p(5004, 4303)], (_, s) => s === "SIGTERM", {
      names: baseNames,
      runtimeWrites: async () => {
        fA.table.rows = tree(B, [5001, 4303], [5003, 1], [5004, 4303]);
        return sharedWrite;
      },
    });
    const k4 = ["5004:SIGTERM", "5004:SIGKILL"];
    expect([await runCancel(fA, 6_500), sigs(fA.signals)]).toEqual([
      ok(fA, "KILL", [sh(5001)]),
      k4,
    ]);
    // Subcase B: reparented 5003 (born) under supervisor -> spared (4303 gets TERM, 4302 gets KILL); Subcase C: recycled 5003 (later) -> SIGTERM.
    const cases: [Parameters<typeof tree>[number], "KILL" | "TERM", string[], string[]][] = [
      [[5003, 4302], "KILL", ["4302:SIGKILL"], ["4303:SIGTERM"]],
      [[5003, 4303, 5003, later], "TERM", ["4302:SIGTERM"], ["5003:SIGTERM"]],
    ];
    for (const [next5003, wantSig, wantGroup, wantSigs] of cases) {
      const f = await cancelling(baseRows, undefined, {
        names: baseNames,
        runtimeWrites: async () => {
          f.table.rows = tree(B, [5001, 4303], next5003);
          return sharedWrite;
        },
      });
      const want = wantSig === "KILL" ? dk(f, [sh(5001)]) : ok(f, wantSig, [sh(5001)]);
      checkRes(f, await runCancel(f, 400), want, wantGroup, wantSigs);
    }
  });
  it("pauses admission of a genuinely waiting hold during a provisional cancel check", async () => {
    for (const outcome of ["refuse", "confirm"] as const) {
      const gate = deferred<Snap>();
      let calls = 0;
      const f = await cancelling([...leader(4302), ...leader(4403)], undefined, {
        cancelPass: async () => (++calls === 1 ? { rows: f.table.rows } : gate.promise),
      });
      const claimB = () => f.line.forTask("B").claim({ pid: 4403, demand: large });
      const wB = await claimB();
      expect(wB.state).toBe("waiting");
      if (!wB.id) throw new Error("waitingB holds a place");
      const cancelB = f.line.forTask("B").cancel(wB.id);
      const ref =
        outcome === "refuse" ? expect(cancelB).rejects.toThrow("could not be read") : null;
      await overSaved(f.line);
      await adv(50);
      f.table.rows = leader(4403);
      f.line.observe(reading, f.table.rows);
      expect(await claimB()).toMatchObject({ id: wB.id, state: "waiting" });
      const rows = f.table.rows;
      gate.resolve(ref ? { rows: null } : { rows, names: nm("4403:infinitary-load") });
      await adv(300);
      if (ref) {
        await ref;
        expect([f.groupSignals, await claimB()]).toEqual([
          [],
          expect.objectContaining({ id: wB.id, state: "running" }),
        ]);
      } else {
        const wOk = ok({ id: wB.id }, "TERM", undefined, "waiting");
        expect([await cancelB, sigs(f.groupSignals)]).toEqual([wOk, ["4403:SIGTERM"]]);
      }
    }
  });
  it("spares a shared runtime's child after a failed name read and re-checks unnamed or exec'd programs", async () => {
    const r = tree(B, [5001, 4303], [5002, 5001], [5003, 4303]);
    const f = await cancelling(r, (_, s) => s === "SIGTERM", {
      cancelPass: async () => {
        if (!f.signals.length)
          return { rows: f.table.rows, names: nm(`${LOAD} 5002:sleep 5003:sh`) };
        f.table.rows = [p(5002, 5001), p(5001, 4303), p(5003, 4303)];
        return { rows: f.table.rows, names: nm("5001:dockerd 5002:sleep 5003:dockerd") };
      },
      runtimeWrites: sharedWrite,
    });
    const want = ok(f, "TERM", [sh(5001), sh(5003)]);
    expect([await runCancel(f, 6_500), sigs(f.signals)]).toEqual([want, ["5003:SIGTERM"]]);
  });
  it("reports KILL and TERM when endOutside sends the signal only after recovering from a missed first reading", async () => {
    const names = nm("4302:infinitary-load 5001:sleep");
    let readableA = true;
    const fA = await cancelling(tree([5001, 4302]), (_, s) => s === "SIGTERM", {
      cancelPass: async () => (readableA ? { rows: fA.table.rows, names } : { rows: null }),
    });
    const ansA = await runCancel(fA, 1_500, async () => {
      await adv(4_900);
      readableA = false;
      await adv(200);
      expect(sigs(fA.signals)).toEqual(["5001:SIGTERM"]);
      readableA = true;
    });
    expect([ansA, sigs(fA.signals)]).toEqual([ok(fA, "KILL"), ["5001:SIGTERM", "5001:SIGKILL"]]);
    let [epermSeen, dropped] = [false, 0];
    const fB = await cancelling(tree([5001, 4302]), undefined, {
      cancelPass: async () =>
        epermSeen && dropped++ === 0 ? { rows: null } : { rows: fB.table.rows, names },
      onStopGroup: () => {
        epermSeen = true;
        fB.table.rows = [p(4302, 4301, 4302, `${born} Z`), p(5001, 1, 5001, born)];
        throw eperm();
      },
    });
    const gotB = [await runCancel(fB, 1_000), dropped > 0, sigs(fB.signals)];
    expect(gotB).toEqual([ok(fB, "TERM"), true, ["5001:SIGTERM"]]);
  });
});
