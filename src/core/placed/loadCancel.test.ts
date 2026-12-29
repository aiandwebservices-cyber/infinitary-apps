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
import { LoadLine } from "./loadLine";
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
 * #2982: cancelling a heavy run left commands started under `timeout` and a throwaway Postgres
 * server started by `pg_ctl` running, because both left the run's process group, and they kept
 * inherited lock file descriptors open. Rule: a cancel ends every living program the run started,
 * directly or through programs it started, whatever group it moved to, and no other program;
 * a run another task declared, an app process group, and what they started take no signal.
 * Fixture: ps rows in the shape the recorded ones above have, for the tree the failure left:
 * `timeout` leading a group with a worker in it, and a server whose workers each lead their own.
 * Failure: a started program missed, or a program of another task, the app, or none signalled.
 */
describe("programs a cancelled run started outside its group (#2982)", () => {
  const born = "Tue Nov  3 21:25:10 2026";
  const later = "Tue Nov  3 21:31:44 2026";
  const program = (pid: number, parent: number, group: number, started = born): ProcessReading => {
    const [row] = processesFromPs(`  ${pid}  ${parent}  ${group} 0:00.03  3100 ${started}\n`) ?? [];
    if (!row) throw new Error("the row reads as ps writes it");
    return row;
  };

  it("finds exactly the ones it started, in every tree of four programs", () => {
    // Bounded check: each of four programs under the system, the run's leader or an earlier one,
    // in the run's group, a group of its own or as another task's run, 9,720 trees, each listed
    // from both ends since the system lists numbers in no order of birth.
    const run = 4302;
    const pids = [5001, 5002, 5003, 5004];
    const kinds = ["run's group", "own group", "another task's run"] as const;
    type Placed = { pid: number; parent: number; kind: (typeof kinds)[number] };
    const trees = pids.reduce<Placed[][]>(
      (trees, pid, at) =>
        trees.flatMap((tree) =>
          [1, run, ...pids.slice(0, at)].flatMap((parent) =>
            kinds.map((kind) => [...tree, { pid, parent, kind }]),
          ),
        ),
      [[]],
    );
    expect(trees).toHaveLength(9_720);
    const row = new Map(
      [1, run, ...pids].flatMap((parent) =>
        pids.flatMap((pid) =>
          [run, pid].map((group) => [`${pid} ${parent} ${group}`, program(pid, parent, group)]),
        ),
      ) as [string, ProcessReading][],
    );
    const top = program(run, 4301, run);
    const wrong: string[] = [];
    for (const tree of trees) {
      const at = new Map(tree.map((each) => [each.pid, each]));
      const started = (each: Placed): boolean => {
        if (each.kind === "another task's run") return false;
        const parent = at.get(each.parent);
        if (!parent) return each.parent === run;
        return parent.kind === "run's group" || started(parent);
      };
      const expected = tree.filter((each) => each.kind !== "run's group" && started(each));
      const rows = tree.map(({ pid, parent, kind }) => {
        const found = row.get(`${pid} ${parent} ${kind === "run's group" ? run : pid}`);
        if (!found) throw new Error("each placed program has its row");
        return found;
      });
      const others = new Set(tree.flatMap((e) => (e.kind === "another task's run" ? [e.pid] : [])));
      for (const listed of [[top, ...rows], [...rows].reverse().concat(top)]) {
        const found = startedOutside(run, listed, others).map((each) => each.pid);
        if (String(found.sort()) !== String(expected.map((each) => each.pid)))
          wrong.push(JSON.stringify({ tree, found }));
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  });

  /** A line over `rows`, where each signal ends the program it reaches unless `survives` says not. */
  async function cancelling(
    rows: ProcessReading[],
    survives: (pid: number, signal: Signal) => boolean = () => false,
    extra: {
      owners?: ConstructorParameters<typeof LoadLine>[0]["owners"];
      groupSurvives?: (signal: Signal) => boolean;
      names?: () => ReadonlyMap<number, string> | undefined;
      cancelPass?: () => Promise<{
        rows: ProcessReading[] | null;
        names?: ReadonlyMap<number, string>;
      }>;
      runtimeWrites?: (pid: number) => Promise<Writes>;
      onRead?: (count: number, stateFile: string) => void;
    } = {},
  ) {
    vi.useFakeTimers();
    const stateFile = join(scratchDir("load-cancel-"), "holds.json");
    const table = { rows: rows as ProcessReading[] | null };
    const signals: [number, Signal][] = [];
    const groupSignals: [number, Signal][] = [];
    const end = (gone: (row: ProcessReading) => boolean) => {
      table.rows = table.rows?.filter((row) => !gone(row)) ?? null;
    };
    let grouped = true;
    let reads = 0;
    const line = new LoadLine({
      stateFile,
      now: () => 0,
      wallClock: () => 0,
      owners: extra.owners,
      runtimeWrites: extra.runtimeWrites,
      processes: async () => {
        reads++;
        extra.onRead?.(reads, stateFile);
        return table.rows;
      },
      cancelPass:
        extra.cancelPass ??
        (extra.names
          ? async () => {
              reads++;
              extra.onRead?.(reads, stateFile);
              return { rows: table.rows, names: extra.names?.() };
            }
          : undefined),
      groupExists: (group) => group !== 4302 || grouped,
      stopGroup: (group, signal) => {
        groupSignals.push([group, signal]);
        if (extra.groupSurvives?.(signal)) return;
        grouped = false;
        end((row) => row.group === group);
      },
      stopOutside: (pid, signal) => {
        signals.push([pid, signal]);
        if (!survives(pid, signal)) end((row) => row.pid === pid);
      },
    });
    lines.push(line);
    line.observe(reading, table.rows);
    const run = await line.forTask("A").claim({ pid: 4302, demand: small });
    if (!run.id) throw new Error("the run holds a place");
    reads = 0;
    return { line, id: run.id, signals, groupSignals, table, stateFile };
  }

  it("asks each living one to end and leaves another task's run below it alone", async () => {
    const f = await cancelling([
      ...leader(4302),
      program(5001, 4302, 5001),
      program(5002, 5001, 5001),
      // Ended, and not collected yet by its own parent.
      program(5003, 5001, 5003, `${born} Z`),
      program(5101, 4302, 5101),
      program(5102, 5101, 5102),
      program(4403, 5001, 4403),
      program(4404, 4403, 4404),
      program(6001, 1, 6001),
    ]);
    await f.line.forTask("B").claim({ pid: 4403, demand: large });
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "TERM" });
    expect(f.signals.sort()).toEqual([
      [5001, "SIGTERM"],
      [5002, "SIGTERM"],
      [5101, "SIGTERM"],
      [5102, "SIGTERM"],
    ]);
    expect(f.line.snapshot().runs.map((run) => run.taskId)).toEqual(["B"]);
  });

  it("leaves the app's own process groups alone and refuses process 1 and below", async () => {
    const app = program(7001, 1, 7001);
    const inAppGroup = program(7002, 4302, 7001);
    const belowAppGroup = program(7003, 7002, 7003);
    const f = await cancelling(
      [
        program(4210, 1, 4210),
        ...leader(4302),
        program(5001, 4302, 5001),
        app,
        inAppGroup,
        belowAppGroup,
      ],
      () => false,
      {
        owners: {
          app: 7001,
          shells: (group) => (group === 4210 ? { owner: "A", shellEnded: false } : undefined),
        },
      },
    );
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "TERM" });
    expect(f.signals).toEqual([[5001, "SIGTERM"]]);
    expect(() => stopOutside(1, "SIGTERM", () => undefined)).toThrow(
      "Process 1 is no run's, so it takes no signal.",
    );
    expect(() => stopOutside(0, "SIGTERM", () => undefined)).toThrow(
      "Process 0 is no run's, so it takes no signal.",
    );
  });

  it("kills what is left after the grace, a program started meanwhile included", async () => {
    const f = await cancelling(
      [...leader(4302), program(5001, 4302, 5001)],
      (_pid, signal) => signal === "SIGTERM",
    );
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(1_000);
    f.table.rows?.push(program(5103, 5001, 5103));
    await vi.advanceTimersByTimeAsync(3_900);
    expect(f.signals).toEqual([
      [5001, "SIGTERM"],
      [5103, "SIGTERM"],
    ]);
    await vi.advanceTimersByTimeAsync(400);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "KILL" });
    expect(f.signals.slice(2)).toEqual([
      [5001, "SIGKILL"],
      [5103, "SIGKILL"],
    ]);
  });

  it("never signals a program that took the number of one it found", async () => {
    const f = await cancelling([...leader(4302), program(5001, 4302, 5001)], () => true);
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(1_000);
    f.table.rows = [program(5001, 1, 5001, later)];
    await vi.advanceTimersByTimeAsync(6_500);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "TERM" });
    expect(f.signals).toEqual([[5001, "SIGTERM"]]);
  });

  it("names the ones it could not see end, and kills none it cannot check", async () => {
    const f = await cancelling([...leader(4302), program(5001, 4302, 5001)], () => true);
    const answer = f.line.forTask("A").cancel(f.id);
    const refused = expect(answer).rejects.toThrow(
      `The run ${f.id} left the line, but programs it started outside its group did not end: process 5001.`,
    );
    await overSaved(f.line);
    f.table.rows = null;
    await vi.advanceTimersByTimeAsync(7_500);
    await refused;
    expect(f.signals).toEqual([[5001, "SIGTERM"]]);
    expect(f.line.snapshot().runs).toEqual([]);
  });

  it("re-reads after the disk save so a number that changed hands during the save takes no signal", async () => {
    const overOnDisk = (file: string) => {
      try {
        return readFileSync(file, "utf8").includes('"over":true');
      } catch {
        return false;
      }
    };
    const f = await cancelling([...leader(4302), program(5001, 4302, 5001)], () => false, {
      onRead: (_count, file) => {
        if (overOnDisk(file)) {
          f.table.rows = [program(4302, 1, 4302, later), program(5201, 4302, 5201, later)];
        }
      },
    });
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "none" });
    expect(f.groupSignals).toEqual([]);
    expect(f.signals).toEqual([]);

    const f2 = await cancelling([...leader(4302), program(5001, 4302, 5001)], () => false, {
      onRead: (_count, file) => {
        if (overOnDisk(file)) {
          f2.table.rows = [...leader(4302), program(5001, 1, 5001, later)];
        }
      },
    });
    const answer2 = f2.line.forTask("A").cancel(f2.id);
    await overSaved(f2.line);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer2).toEqual({ id: f2.id, state: "running", signal: "TERM" });
    expect(f2.groupSignals).toEqual([[4302, "SIGTERM"]]);
    expect(f2.signals).toEqual([]);
  });

  it("restores the prior hold on a pre-signal post-save refusal and keeps cancel exclusive", async () => {
    const overOnDisk = (file: string) => {
      try {
        return readFileSync(file, "utf8").includes('"over":true');
      } catch {
        return false;
      }
    };
    const f = await cancelling([...leader(4302)], () => false, {
      onRead: (_count, file) => {
        if (overOnDisk(file)) f.table.rows = null;
      },
    });
    const answer = f.line.forTask("A").cancel(f.id);
    const refused = expect(answer).rejects.toThrow(
      "This computer's process list could not be read",
    );
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(200);
    await refused;
    await f.line.written();
    expect(readFileSync(f.stateFile, "utf8")).not.toContain('"over":true');
    expect(f.groupSignals).toEqual([]);
    // The waiting/running run can still be claimed without hitting CANCELLED_GONE.
    f.table.rows = [...leader(4302)];
    const recheck = await f.line.forTask("A").claim({ pid: 4302, demand: small });
    expect(recheck.id).toBe(f.id);

    // During a delayed pre-signal snapshot, a concurrent cancel is refused and a wrapper claim does not see CANCELLED_GONE.
    const gate = deferred<{ rows: ProcessReading[] | null; names?: ReadonlyMap<number, string> }>();
    let passCalls = 0;
    const f2 = await cancelling([...leader(4302)], () => false, {
      cancelPass: async () => {
        passCalls++;
        if (passCalls === 1) return { rows: f2.table.rows };
        return gate.promise;
      },
    });
    const first = f2.line.forTask("A").cancel(f2.id);
    const firstRefused = expect(first).rejects.toThrow(
      "This computer's process list could not be read",
    );
    await overSaved(f2.line);
    await vi.advanceTimersByTimeAsync(50);
    await expect(f2.line.forTask("A").cancel(f2.id)).rejects.toThrow("is already being cancelled");
    const midClaim = await f2.line.forTask("A").claim({ pid: 4302, demand: small });
    expect(midClaim.id).toBe(f2.id);
    gate.resolve({ rows: null });
    await vi.advanceTimersByTimeAsync(200);
    await firstRefused;
    expect(f2.groupSignals).toEqual([]);
  });

  it("stops following the run's group number once the group has ended", async () => {
    const f = await cancelling(
      [...leader(4302), program(5001, 4302, 5001)],
      (_pid, signal) => signal === "SIGTERM",
    );
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(1_000);
    // Group 4302 ended on TERM; 4302 returns with a later birth and starts 5201 in its own group.
    f.table.rows?.push(program(4302, 1, 4302, later), program(5201, 4302, 5201, later));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "KILL" });
    expect(f.signals).toEqual([
      [5001, "SIGTERM"],
      [5001, "SIGKILL"],
    ]);
  });

  it("checks startedOutside options across group states, leader births, and skipped subtrees in both row orders", () => {
    const known = [
      program(5001, 4302, 5001),
      program(5010, 4302, 5010),
      program(5011, 5010, 5011),
      program(5012, 5010, 4302),
      program(5013, 5012, 5013),
    ];
    for (const groupLives of [true, false])
      for (const leaderState of ["born", "later", "absent"] as const) {
        const base: ProcessReading[] = [
          ...(leaderState === "born"
            ? [program(4302, 4301, 4302, born)]
            : leaderState === "later"
              ? [program(4302, 1, 4302, later)]
              : []),
          program(4399, leaderState === "absent" ? 1 : 4302, 4302, later),
          program(5202, 4399, 5202, later),
          ...known,
        ];
        const expect5202 = groupLives && leaderState !== "later";
        const expected = expect5202 ? [5001, 5202] : [5001];
        for (const ordered of [base, [...base].reverse()]) {
          const found = startedOutside(4302, ordered, new Set(), known, {
            started: born,
            groupLives,
            skip: new Set([5010]),
          })
            .map((row) => row.pid)
            .sort((a, b) => a - b);
          expect(found).toEqual(expected);
        }
      }
  });

  it("never escalates SIGKILL to a replaced or unreadable group leader", async () => {
    const f = await cancelling([...leader(4302)], () => false, {
      groupSurvives: () => true,
    });
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(1_000);
    f.table.rows = [program(4302, 1, 4302, later)];
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "TERM" });
    expect(f.groupSignals).toEqual([[4302, "SIGTERM"]]);

    const f2 = await cancelling([...leader(4302)], () => false, {
      groupSurvives: () => true,
    });
    const answer2 = f2.line.forTask("A").cancel(f2.id);
    const refused2 = expect(answer2).rejects.toThrow("took no kill signal");
    await overSaved(f2.line);
    await vi.advanceTimersByTimeAsync(1_000);
    f2.table.rows = null;
    await vi.advanceTimersByTimeAsync(7_000);
    await refused2;
    expect(f2.groupSignals).toEqual([[4302, "SIGTERM"]]);
  });

  it("revalidates group, outside births, same-named replacements, and membership after delayed runtime reads", async () => {
    // Subcase A: during slow runtimeWrites on qemu 5003, outside 5001 is replaced by a same-named
    // unrelated process (later birth) -> fresh atomic snapshot drops 5001 and stops only 5003.
    const gate = deferred<Writes>();
    const namesA = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "bash"],
      [5001, "qemu-system-x86_64"],
      [5003, "qemu-system-x86_64"],
    ]);
    const f = await cancelling(
      [
        ...leader(4302),
        program(4303, 4302, 4302),
        program(5001, 4303, 5001),
        program(5003, 4303, 5003),
      ],
      () => false,
      {
        names: () => namesA,
        runtimeWrites: async (pid) =>
          pid === 5003 ? gate.promise : { inside: true, outside: false },
      },
    );
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(100);
    // Replace outside 5001 with an unrelated same-named process (later birth) while 5003's read waits.
    f.table.rows = [
      ...leader(4302),
      program(4303, 4302, 4302),
      program(5001, 1, 5001, later),
      program(5003, 4303, 5003),
    ];
    gate.resolve({ inside: true, outside: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(await answer).toEqual({ id: f.id, state: "running", signal: "TERM" });
    expect(f.signals).toEqual([[5003, "SIGTERM"]]);

    // Subcase B: during slow runtimeWrites, group leader 4302 is replaced (later birth) while
    // already-found outside server 5001 stays alive under init -> zero group signals, 5001 stopped.
    const gate2 = deferred<Writes>();
    const namesB = new Map<number, string>([
      [4302, "infinitary-load"],
      [5001, "sleep"],
      [5003, "qemu-system-x86_64"],
    ]);
    const f2 = await cancelling(
      [...leader(4302), program(5001, 4302, 5001), program(5003, 4302, 5003)],
      () => false,
      {
        names: () => namesB,
        runtimeWrites: async () => gate2.promise,
      },
    );
    const answer2 = f2.line.forTask("A").cancel(f2.id);
    await overSaved(f2.line);
    await vi.advanceTimersByTimeAsync(100);
    f2.table.rows = [program(4302, 1, 4302, later), program(5001, 1, 5001, born)];
    gate2.resolve({ inside: true, outside: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(await answer2).toEqual({ id: f2.id, state: "running", signal: "TERM" });
    expect(f2.groupSignals).toEqual([]);
    expect(f2.signals).toEqual([[5001, "SIGTERM"]]);

    // Subcase C: a new in-group shared runtime arriving during delayed writesOf is caught on the
    // fresh snapshot and blocks the group broadcast on TERM; same on SIGKILL before escalation.
    const gate3 = deferred<Writes>();
    const namesC = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "bash"],
      [5003, "qemu-system-x86_64"],
    ]);
    const f3 = await cancelling(
      [...leader(4302), program(4303, 4302, 4302), program(5003, 4303, 5003)],
      () => false,
      {
        names: () => namesC,
        runtimeWrites: async (pid) =>
          pid === 5003 ? gate3.promise : { inside: false, outside: true },
      },
    );
    const answer3 = f3.line.forTask("A").cancel(f3.id);
    const refused3 = expect(answer3).rejects.toThrow("dockerd (process 4304)");
    await overSaved(f3.line);
    await vi.advanceTimersByTimeAsync(100);
    f3.table.rows = [
      ...leader(4302),
      program(4303, 4302, 4302),
      program(4304, 4303, 4302, later),
      program(5003, 4303, 5003),
    ];
    namesC.set(4304, "dockerd");
    gate3.resolve({ inside: true, outside: false });
    await vi.advanceTimersByTimeAsync(300);
    await refused3;
    expect(f3.groupSignals).toEqual([]);

    // Subcase D: group survives TERM; a new shared runtime joins the group during the grace period,
    // so the pre-KILL membership check refuses SIGKILL naming the shared runtime and sends no kill.
    const namesD = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "bash"],
    ]);
    const f4 = await cancelling([...leader(4302), program(4303, 4302, 4302)], () => false, {
      groupSurvives: () => true,
      names: () => namesD,
      runtimeWrites: async () => ({ inside: false, outside: true }),
    });
    const answer4 = f4.line.forTask("A").cancel(f4.id);
    const refused4 = expect(answer4).rejects.toThrow("dockerd (process 4304)");
    await overSaved(f4.line);
    await vi.advanceTimersByTimeAsync(1_000);
    f4.table.rows = [...leader(4302), program(4303, 4302, 4302), program(4304, 4303, 4302, later)];
    namesD.set(4304, "dockerd");
    await vi.advanceTimersByTimeAsync(6_000);
    await refused4;
    expect(f4.groupSignals).toEqual([[4302, "SIGTERM"]]);
  });

  it("reclassifies outside targets after a delayed EPERM group refusal on both TERM and KILL", async () => {
    vi.useFakeTimers();
    const eperm = () => Object.assign(new Error("EPERM"), { code: "EPERM" });

    // Subcase A: TERM to group 4302 throws EPERM; while noneLiving awaits the process table,
    // group 4302 turns zombie, outside 5001 is replaced (later birth), and outside 5002 execs dockerd.
    let rowsA: ProcessReading[] = [
      ...leader(4302),
      program(5001, 4302, 5001, born),
      program(5002, 4302, 5002, born),
    ];
    let namesA = new Map<number, string>([
      [4302, "infinitary-load"],
      [5001, "sleep"],
      [5002, "sh"],
    ]);
    const noneLivingGateA = deferred<ProcessReading[] | null>();
    let termRefusedA = false;
    const signalsA: [number, Signal][] = [];
    const lineA = new LoadLine({
      stateFile: join(scratchDir("load-cancel-eperm-term-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => (termRefusedA ? noneLivingGateA.promise : rowsA),
      cancelPass: async () => ({ rows: rowsA, names: new Map(namesA) }),
      runtimeWrites: async () => ({ inside: false, outside: true }),
      groupExists: (group) => rowsA.some((row) => row.group === group),
      stopGroup: () => {
        termRefusedA = true;
        throw eperm();
      },
      stopOutside: (pid, signal) => {
        signalsA.push([pid, signal]);
        rowsA = rowsA.filter((row) => row.pid !== pid);
      },
    });
    lines.push(lineA);
    lineA.observe(reading, rowsA);
    const runA = await lineA.forTask("A").claim({ pid: 4302, demand: small });
    if (!runA.id) throw new Error("runA holds a place");
    const ansA = lineA.forTask("A").cancel(runA.id);
    await overSaved(lineA);
    await vi.advanceTimersByTimeAsync(50);
    expect(termRefusedA).toBe(true);
    // Change outside identities while noneLiving is awaiting the delayed table read.
    rowsA = [
      program(4302, 4301, 4302, `${born} Z`),
      program(5001, 1, 5001, later),
      program(5002, 1, 5002, born),
    ];
    namesA = new Map([
      [4302, "infinitary-load"],
      [5001, "sleep"],
      [5002, "dockerd"],
    ]);
    noneLivingGateA.resolve(rowsA);
    await vi.advanceTimersByTimeAsync(300);
    expect(await ansA).toEqual({
      id: runA.id,
      state: "running",
      signal: "none",
      shared: [{ pid: 5002, name: "dockerd" }],
    });
    expect(signalsA).toEqual([]);

    // Subcase B: group and outside targets survive TERM; KILL to group 4302 throws EPERM; while
    // noneLiving awaits, 5001 is replaced (later birth) and 5002 execs dockerd -> zero SIGKILLs.
    let rowsB: ProcessReading[] = [
      ...leader(4302),
      program(5001, 4302, 5001, born),
      program(5002, 4302, 5002, born),
    ];
    let namesB = new Map<number, string>([
      [4302, "infinitary-load"],
      [5001, "sleep"],
      [5002, "sh"],
    ]);
    const noneLivingGateB = deferred<ProcessReading[] | null>();
    let killRefusedB = false;
    const signalsB: [number, Signal][] = [];
    const lineB = new LoadLine({
      stateFile: join(scratchDir("load-cancel-eperm-kill-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => (killRefusedB ? noneLivingGateB.promise : rowsB),
      cancelPass: async () => ({ rows: rowsB, names: new Map(namesB) }),
      runtimeWrites: async () => ({ inside: false, outside: true }),
      groupExists: (group) => rowsB.some((row) => row.group === group),
      stopGroup: (_group, signal) => {
        if (signal === "SIGKILL") {
          killRefusedB = true;
          throw eperm();
        }
      },
      stopOutside: (pid, signal) => {
        signalsB.push([pid, signal]);
        if (signal === "SIGKILL") rowsB = rowsB.filter((row) => row.pid !== pid);
      },
    });
    lines.push(lineB);
    lineB.observe(reading, rowsB);
    const runB = await lineB.forTask("A").claim({ pid: 4302, demand: small });
    if (!runB.id) throw new Error("runB holds a place");
    const ansB = lineB.forTask("A").cancel(runB.id);
    await overSaved(lineB);
    await vi.advanceTimersByTimeAsync(5_200);
    expect(killRefusedB).toBe(true);
    rowsB = [
      program(4302, 4301, 4302, `${born} Z`),
      program(5001, 1, 5001, later),
      program(5002, 1, 5002, born),
    ];
    namesB = new Map([
      [4302, "infinitary-load"],
      [5001, "sleep"],
      [5002, "dockerd"],
    ]);
    noneLivingGateB.resolve(rowsB);
    await vi.advanceTimersByTimeAsync(400);
    expect(await ansB).toEqual({
      id: runB.id,
      state: "running",
      signal: "TERM",
      shared: [{ pid: 5002, name: "dockerd" }],
    });
    expect(signalsB.sort()).toEqual([
      [5001, "SIGTERM"],
      [5002, "SIGTERM"],
    ]);
  });

  it("leaves a shared virtual machine or container runtime and its children running, and names it", async () => {
    const names = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "bash"],
      [5001, "dockerd"],
      [5002, "containerd-shim"],
      [5003, "qemu-system-x86_64"],
      [5004, "postgres"],
      [5005, "virtiofsd"],
    ]);
    const writesByPid = new Map<number, Writes>([
      [5001, { inside: false, outside: true }],
      [5003, { inside: true, outside: false }],
      [5005, { inside: true, outside: false }],
    ]);
    const f = await cancelling(
      [
        ...leader(4302),
        program(4303, 4302, 4302),
        program(5001, 4303, 5001),
        program(5002, 5001, 5002),
        program(5003, 4303, 5003),
        program(5004, 4303, 5004),
        program(5005, 4303, 5005),
      ],
      () => false,
      {
        names: () => names,
        runtimeWrites: async (pid) => writesByPid.get(pid) ?? { inside: false, outside: false },
      },
    );
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer).toEqual({
      id: f.id,
      state: "running",
      signal: "TERM",
      shared: [
        { pid: 5001, name: "dockerd" },
        { pid: 5005, name: "virtiofsd" },
      ],
    });
    expect(f.signals.sort()).toEqual([
      [5003, "SIGTERM"],
      [5004, "SIGTERM"],
    ]);

    const macPass = parseMacCancelPass(
      [
        "  5001  4303  5001 S   Tue Nov  3 21:25:10 2026 /Applications/Docker.app/Contents/MacOS/com.docker.backend",
        "  5002  4303  5002 S   Tue Nov  3 21:25:10 2026 /usr/local/bin/vfkit",
        "  5003  4303  5003 S   Tue Nov  3 21:25:10 2026 /Applications/Docker.app/Contents/MacOS/Docker Desktop",
        "  5004  4303  5004 Z   Tue Nov  3 21:25:10 2026 (defunct)",
      ].join("\n"),
    );
    expect(macPass?.names.get(5001)).toBe("com.docker.backend");
    expect(macPass?.names.get(5002)).toBe("vfkit");
    expect(macPass?.names.get(5003)).toBe("Docker Desktop");
    expect(macPass?.rows.find((row) => row.pid === 5001)).toMatchObject({
      pid: 5001,
      parent: 4303,
      group: 5001,
      started: "Tue Nov  3 21:25:10 2026",
    });
    expect(macPass?.rows.find((row) => row.pid === 5004)?.exited).toBe(true);
    const macWrites = writtenFilesFromLsof(
      "p5001\nf6\nau\ntREG\nn/tmp/task/disk.img\nf7\nar\ntREG\nn/etc/hosts\nf8\naw\ntBLK\nn/dev/disk9\np9999\nf6\naw\ntREG\nn/other/disk.img\n",
      5001,
    );
    expect(macWrites).toEqual(["/tmp/task/disk.img", "/dev/disk9"]);
  });

  it("refuses unsafe group broadcasts to shared runtimes in the group or direct payload", async () => {
    const f = await cancelling(
      [...leader(4302), program(4303, 4302, 4302), program(5002, 4303, 5002)],
      () => false,
      {
        names: () =>
          new Map([
            [4302, "infinitary-load"],
            [4303, "dockerd"],
            [5002, "sleep"],
          ]),
        runtimeWrites: async () => ({ inside: false, outside: true }),
      },
    );
    const answer = f.line.forTask("A").cancel(f.id);
    const refused = expect(answer).rejects.toThrow("dockerd (process 4303)");
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(200);
    await refused;
    expect(f.groupSignals).toEqual([]);
    expect(f.signals).toEqual([]);

    // Direct payload of supervisor 4302 that moved into its own group would still take forwarded TERM,
    // including when a Mac launch receipt stores UTC birth time while ps reports local time.
    const f2 = await cancelling([...leader(4302), program(5001, 4302, 5001)], () => false, {
      names: () =>
        new Map([
          [4302, "infinitary-load"],
          [5001, "dockerd"],
        ]),
      runtimeWrites: async () => ({ inside: false, outside: true }),
    });
    // Persist a Mac-format UTC receipt on the hold to confirm direct-payload matching across formats.
    const saved = JSON.parse(readFileSync(f2.stateFile, "utf8")) as Array<Record<string, unknown>>;
    if (saved[0]) saved[0].launch = { pid: 5001, started: "utc:Wed Nov  4 02:25:10 2026" };
    writeFileSync(f2.stateFile, JSON.stringify(saved));
    const f2Reloaded = new LoadLine({
      stateFile: f2.stateFile,
      now: () => 0,
      wallClock: () => 0,
      processes: async () => f2.table.rows,
      cancelPass: async () => ({
        rows: f2.table.rows,
        names: new Map([
          [4302, "infinitary-load"],
          [5001, "dockerd"],
        ]),
      }),
      runtimeWrites: async () => ({ inside: false, outside: true }),
      stopGroup: (group, signal) => f2.groupSignals.push([group, signal]),
      stopOutside: (pid, signal) => f2.signals.push([pid, signal]),
    });
    lines.push(f2Reloaded);
    const answer2 = f2Reloaded.forTask("A").cancel(f2.id);
    const refused2 = expect(answer2).rejects.toThrow("dockerd (process 5001)");
    await overSaved(f2Reloaded);
    await vi.advanceTimersByTimeAsync(200);
    await refused2;
    expect(f2.groupSignals).toEqual([]);
    expect(f2.signals).toEqual([]);

    // Outside shared runtime 5001 with child 5002 still in run group 4302 blocks group broadcast too.
    const f3 = await cancelling(
      [
        ...leader(4302),
        program(4303, 4302, 4302),
        program(5001, 4303, 5001),
        program(5002, 5001, 4302),
      ],
      () => false,
      {
        names: () =>
          new Map([
            [4302, "infinitary-load"],
            [4303, "bash"],
            [5001, "dockerd"],
            [5002, "helper"],
          ]),
        runtimeWrites: async () => ({ inside: false, outside: true }),
      },
    );
    const answer3 = f3.line.forTask("A").cancel(f3.id);
    const refused3 = expect(answer3).rejects.toThrow("dockerd (process 5001)");
    await overSaved(f3.line);
    await vi.advanceTimersByTimeAsync(200);
    await refused3;
    expect(f3.groupSignals).toEqual([]);
    expect(f3.signals).toEqual([]);
  });

  it("preserves Windows job cancellation when the production pass carries no process names", async () => {
    vi.spyOn(platform, "hostPlatform").mockReturnValue("win32");
    const rows: ProcessReading[] = [...leader(4302), ...leader(4403)];
    let liveRows = [...rows];
    vi.spyOn(processResources, "readProcessPass").mockImplementation(async () => ({
      rows: liveRows,
      began: 0,
      ended: 0,
      beganWall: 0,
    }));
    vi.spyOn(processResources, "readProcesses").mockImplementation(async () => liveRows);
    const groupSignals: [number, Signal][] = [];
    const outsideSignals: [number, Signal][] = [];
    const line = new LoadLine({
      stateFile: join(scratchDir("load-cancel-win-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      groupExists: (group) => liveRows.some((row) => row.group === group),
      stopGroup: (group, signal) => {
        groupSignals.push([group, signal]);
        liveRows = liveRows.filter((row) => row.group !== group);
      },
      stopOutside: (pid, signal) => outsideSignals.push([pid, signal]),
    });
    lines.push(line);
    line.observe(reading, liveRows);
    const runningRun = await line.forTask("A").claim({ pid: 4302, demand: small });
    const waitingRun = await line.forTask("B").claim({ pid: 4403, demand: large });
    if (!runningRun.id || !waitingRun.id) throw new Error("both runs hold a place");

    expect(await line.forTask("B").cancel(waitingRun.id)).toEqual({
      id: waitingRun.id,
      state: "waiting",
      signal: "TERM",
    });
    expect(await line.forTask("A").cancel(runningRun.id)).toEqual({
      id: runningRun.id,
      state: "running",
      signal: "TERM",
    });
    expect(groupSignals).toEqual([
      [4403, "SIGTERM"],
      [4302, "SIGTERM"],
    ]);
    expect(outsideSignals).toEqual([]);
  });

  it("reclassifies a changed outside ancestor before signalling its child in either outside or run-group placement", async () => {
    vi.useFakeTimers();
    vi.spyOn(platform, "hostPlatform").mockReturnValue("linux");
    // Subcase A: outside shell 5001 with outside child 5002 execs into dockerd during qemu 5003 write check.
    let liveRowsA: ProcessReading[] = [
      ...leader(4302),
      program(4303, 4302, 4302),
      program(5001, 4303, 5001),
      program(5002, 5001, 5002),
      program(5003, 4303, 5003),
    ];
    let namesA = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "bash"],
      [5001, "sh"],
      [5002, "sleep"],
      [5003, "qemu-system-x86_64"],
    ]);
    vi.spyOn(processResources, "readProcessPass").mockImplementation(async () => ({
      rows: liveRowsA,
      names: new Map(namesA),
      began: 0,
      ended: 0,
      beganWall: 0,
    }));
    vi.spyOn(processResources, "readProcesses").mockImplementation(async () => liveRowsA);
    const signalsA: [number, Signal][] = [];
    const groupSignalsA: [number, Signal][] = [];
    const lineA = new LoadLine({
      stateFile: join(scratchDir("load-cancel-anc-a-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      runtimeWrites: async (pid) => {
        if (pid === 5003) {
          namesA = new Map(namesA).set(5001, "dockerd");
          return { inside: true, outside: false };
        }
        return { inside: false, outside: true };
      },
      groupExists: (group) => liveRowsA.some((row) => row.group === group),
      stopGroup: (group, signal) => {
        groupSignalsA.push([group, signal]);
        liveRowsA = liveRowsA.filter((row) => row.group !== group);
      },
      stopOutside: (pid, signal) => {
        signalsA.push([pid, signal]);
        liveRowsA = liveRowsA.filter((row) => row.pid !== pid);
      },
    });
    lines.push(lineA);
    lineA.observe(reading, liveRowsA);
    const runA = await lineA.forTask("A").claim({ pid: 4302, demand: small });
    if (!runA.id) throw new Error("runA holds a place");
    const ansA = lineA.forTask("A").cancel(runA.id);
    await overSaved(lineA);
    await vi.advanceTimersByTimeAsync(400);
    expect(await ansA).toEqual({
      id: runA.id,
      state: "running",
      signal: "TERM",
      shared: [{ pid: 5001, name: "dockerd" }],
    });
    expect(signalsA).toEqual([[5003, "SIGTERM"]]);

    // Subcase B: outside shell 5001 with child 5002 still in run group 4302 execs into dockerd during 5003 write check.
    let liveRowsB: ProcessReading[] = [
      ...leader(4302),
      program(4303, 4302, 4302),
      program(5001, 4303, 5001),
      program(5002, 5001, 4302),
      program(5003, 4303, 5003),
    ];
    let namesB = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "bash"],
      [5001, "sh"],
      [5002, "helper"],
      [5003, "qemu-system-x86_64"],
    ]);
    vi.spyOn(processResources, "readProcessPass").mockImplementation(async () => ({
      rows: liveRowsB,
      names: new Map(namesB),
      began: 0,
      ended: 0,
      beganWall: 0,
    }));
    vi.spyOn(processResources, "readProcesses").mockImplementation(async () => liveRowsB);
    const signalsB: [number, Signal][] = [];
    const groupSignalsB: [number, Signal][] = [];
    const lineB = new LoadLine({
      stateFile: join(scratchDir("load-cancel-anc-b-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      runtimeWrites: async (pid) => {
        if (pid === 5003) {
          namesB = new Map(namesB).set(5001, "dockerd");
          return { inside: true, outside: false };
        }
        return { inside: false, outside: true };
      },
      groupExists: (group) => liveRowsB.some((row) => row.group === group),
      stopGroup: (group, signal) => {
        groupSignalsB.push([group, signal]);
        liveRowsB = liveRowsB.filter((row) => row.group !== group);
      },
      stopOutside: (pid, signal) => {
        signalsB.push([pid, signal]);
        liveRowsB = liveRowsB.filter((row) => row.pid !== pid);
      },
    });
    lines.push(lineB);
    lineB.observe(reading, liveRowsB);
    const runB = await lineB.forTask("A").claim({ pid: 4302, demand: small });
    if (!runB.id) throw new Error("runB holds a place");
    const ansB = lineB.forTask("A").cancel(runB.id);
    const refusedB = expect(ansB).rejects.toThrow("dockerd (process 5001)");
    await overSaved(lineB);
    await vi.advanceTimersByTimeAsync(400);
    await refusedB;
    expect(groupSignalsB).toEqual([]);
    expect(signalsB).toEqual([]);
  });

  it("uses one consistent Mac cancel snapshot after slow runtime file reads so an exec'd runtime takes no signal", async () => {
    vi.useFakeTimers();
    vi.spyOn(platform, "hostPlatform").mockReturnValue("darwin");
    // Subcase A: outside shell 5001 (with child 5002) execs into dockerd during qemu 5003 lsof read.
    let liveRowsA: ProcessReading[] = [
      ...leader(4302),
      program(4303, 4302, 4302),
      program(5001, 4303, 5001),
      program(5002, 5001, 5002),
      program(5003, 4303, 5003),
    ];
    let currentNamesA = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "bash"],
      [5001, "sh"],
      [5002, "sleep"],
      [5003, "qemu-system-x86_64"],
    ]);
    vi.spyOn(openFiles, "macCancelPass").mockImplementation(async () => ({
      rows: liveRowsA,
      names: new Map(currentNamesA),
    }));
    vi.spyOn(processResources, "readProcesses").mockImplementation(async () => liveRowsA);
    const signalsA: [number, Signal][] = [];
    const groupSignalsA: [number, Signal][] = [];
    const lineA = new LoadLine({
      stateFile: join(scratchDir("load-cancel-mac-a-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      runtimeWrites: async (pid) => {
        if (pid === 5003) {
          currentNamesA = new Map(currentNamesA).set(5001, "dockerd");
          return { inside: true, outside: false };
        }
        return { inside: false, outside: true };
      },
      groupExists: (group) => liveRowsA.some((row) => row.group === group),
      stopGroup: (group, signal) => {
        groupSignalsA.push([group, signal]);
        liveRowsA = liveRowsA.filter((row) => row.group !== group);
      },
      stopOutside: (pid, signal) => {
        signalsA.push([pid, signal]);
        liveRowsA = liveRowsA.filter((row) => row.pid !== pid);
      },
    });
    lines.push(lineA);
    lineA.observe(reading, liveRowsA);
    const runA = await lineA.forTask("A").claim({ pid: 4302, demand: small });
    if (!runA.id) throw new Error("runA holds a place");
    const ansA = lineA.forTask("A").cancel(runA.id);
    await overSaved(lineA);
    await vi.advanceTimersByTimeAsync(400);
    expect(await ansA).toEqual({
      id: runA.id,
      state: "running",
      signal: "TERM",
      shared: [{ pid: 5001, name: "dockerd" }],
    });
    expect(signalsA).toEqual([[5003, "SIGTERM"]]);

    // Subcase B: in-group shell 4303 execs into dockerd during qemu 5003 lsof read -> refuses broadcast.
    let liveRowsB: ProcessReading[] = [
      ...leader(4302),
      program(4303, 4302, 4302),
      program(5003, 4303, 5003),
    ];
    let currentNamesB = new Map<number, string>([
      [4302, "infinitary-load"],
      [4303, "sh"],
      [5003, "qemu-system-x86_64"],
    ]);
    vi.spyOn(openFiles, "macCancelPass").mockImplementation(async () => ({
      rows: liveRowsB,
      names: new Map(currentNamesB),
    }));
    vi.spyOn(processResources, "readProcesses").mockImplementation(async () => liveRowsB);
    const signalsB: [number, Signal][] = [];
    const groupSignalsB: [number, Signal][] = [];
    const lineB = new LoadLine({
      stateFile: join(scratchDir("load-cancel-mac-b-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      runtimeWrites: async (pid) => {
        if (pid === 5003) {
          currentNamesB = new Map(currentNamesB).set(4303, "dockerd");
          return { inside: true, outside: false };
        }
        return { inside: false, outside: true };
      },
      groupExists: (group) => liveRowsB.some((row) => row.group === group),
      stopGroup: (group, signal) => {
        groupSignalsB.push([group, signal]);
        liveRowsB = liveRowsB.filter((row) => row.group !== group);
      },
      stopOutside: (pid, signal) => {
        signalsB.push([pid, signal]);
        liveRowsB = liveRowsB.filter((row) => row.pid !== pid);
      },
    });
    lines.push(lineB);
    lineB.observe(reading, liveRowsB);
    const runB = await lineB.forTask("A").claim({ pid: 4302, demand: small });
    if (!runB.id) throw new Error("runB holds a place");
    const ansB = lineB.forTask("A").cancel(runB.id);
    const refusedB = expect(ansB).rejects.toThrow("dockerd (process 4303)");
    await overSaved(lineB);
    await vi.advanceTimersByTimeAsync(400);
    await refusedB;
    expect(groupSignalsB).toEqual([]);
    expect(signalsB).toEqual([]);
  });

  it("keeps observed shared-runtime descendants protected after reparenting without protecting recycled PIDs", async () => {
    // Subcase A: dockerd 5001 -> helper 5002 -> child 5003 (born); helper exits during lookup and
    // 5003 reparents to init (parent 1) with the same birth -> 5003 stays excluded across polls.
    const fA = await cancelling(
      [
        ...leader(4302),
        program(4303, 4302, 4302),
        program(5001, 4303, 5001),
        program(5002, 5001, 5002),
        program(5003, 5002, 5003, born),
        program(5004, 4303, 5004, born),
      ],
      (_pid, signal) => signal === "SIGTERM",
      {
        names: () =>
          new Map([
            [4302, "infinitary-load"],
            [4303, "bash"],
            [5001, "dockerd"],
            [5002, "containerd-shim"],
            [5003, "sleep"],
            [5004, "sleep"],
          ]),
        runtimeWrites: async () => {
          // Helper 5002 exits during runtimeWrites; 5003 reparents to init keeping its birth.
          fA.table.rows = [
            ...leader(4302),
            program(4303, 4302, 4302),
            program(5001, 4303, 5001),
            program(5003, 1, 5003, born),
            program(5004, 4303, 5004, born),
          ];
          return { inside: false, outside: true };
        },
      },
    );
    const ansA = fA.line.forTask("A").cancel(fA.id);
    await overSaved(fA.line);
    await vi.advanceTimersByTimeAsync(6_500);
    expect(await ansA).toEqual({
      id: fA.id,
      state: "running",
      signal: "KILL",
      shared: [{ pid: 5001, name: "dockerd" }],
    });
    expect(fA.signals).toEqual([
      [5004, "SIGTERM"],
      [5004, "SIGKILL"],
    ]);

    // Subcase B: reparented child 5003 (born) moves under supervisor 4302 -> unsafe broadcast refused;
    // recycled PID 5003 (later) under the run is NOT protected and takes SIGTERM.
    const fB = await cancelling(
      [
        ...leader(4302),
        program(4303, 4302, 4302),
        program(5001, 4303, 5001),
        program(5002, 5001, 5002),
        program(5003, 5002, 5003, born),
      ],
      () => false,
      {
        names: () =>
          new Map([
            [4302, "infinitary-load"],
            [4303, "bash"],
            [5001, "dockerd"],
            [5002, "containerd-shim"],
            [5003, "sleep"],
          ]),
        runtimeWrites: async () => {
          fB.table.rows = [
            ...leader(4302),
            program(4303, 4302, 4302),
            program(5001, 4303, 5001),
            program(5003, 4302, 5003, born),
          ];
          return { inside: false, outside: true };
        },
      },
    );
    const ansB = fB.line.forTask("A").cancel(fB.id);
    const refusedB = expect(ansB).rejects.toThrow("dockerd (process 5001)");
    await overSaved(fB.line);
    await vi.advanceTimersByTimeAsync(400);
    await refusedB;
    expect(fB.groupSignals).toEqual([]);

    const fC = await cancelling(
      [
        ...leader(4302),
        program(4303, 4302, 4302),
        program(5001, 4303, 5001),
        program(5002, 5001, 5002),
        program(5003, 5002, 5003, born),
      ],
      () => false,
      {
        names: () =>
          new Map([
            [4302, "infinitary-load"],
            [4303, "bash"],
            [5001, "dockerd"],
            [5002, "containerd-shim"],
            [5003, "sleep"],
          ]),
        runtimeWrites: async () => {
          // 5003 (born) exited and 4303 spawned a new process reusing PID 5003 with later birth.
          fC.table.rows = [
            ...leader(4302),
            program(4303, 4302, 4302),
            program(5001, 4303, 5001),
            program(5003, 4303, 5003, later),
          ];
          return { inside: false, outside: true };
        },
      },
    );
    const ansC = fC.line.forTask("A").cancel(fC.id);
    await overSaved(fC.line);
    await vi.advanceTimersByTimeAsync(400);
    expect(await ansC).toEqual({
      id: fC.id,
      state: "running",
      signal: "TERM",
      shared: [{ pid: 5001, name: "dockerd" }],
    });
    expect(fC.signals).toEqual([[5003, "SIGTERM"]]);
  });

  it("pauses admission of a genuinely waiting hold during a provisional cancel check", async () => {
    vi.useFakeTimers();
    let rows: ProcessReading[] = [...leader(4302), ...leader(4403)];
    const groupSignals: [number, Signal][] = [];
    const gate = deferred<{ rows: ProcessReading[] | null; names?: ReadonlyMap<number, string> }>();
    let passCalls = 0;
    const line = new LoadLine({
      stateFile: join(scratchDir("load-cancel-wait-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => rows,
      cancelPass: async () => {
        passCalls++;
        if (passCalls === 1) return { rows };
        return gate.promise;
      },
      groupExists: (group) => rows.some((row) => row.group === group),
      stopGroup: (group, signal) => {
        groupSignals.push([group, signal]);
        rows = rows.filter((row) => row.group !== group);
      },
      stopOutside: () => {},
    });
    lines.push(line);
    line.observe(reading, rows);
    const runningA = await line.forTask("A").claim({ pid: 4302, demand: small });
    const waitingB = await line.forTask("B").claim({ pid: 4403, demand: large });
    expect(runningA.state).toBe("running");
    expect(waitingB.state).toBe("waiting");
    if (!waitingB.id) throw new Error("waitingB holds a place");

    const cancelB = line.forTask("B").cancel(waitingB.id);
    const refusedB = expect(cancelB).rejects.toThrow(
      "This computer's process list could not be read",
    );
    await overSaved(line);
    await vi.advanceTimersByTimeAsync(50);

    // Run A ends freeing capacity while waitingB's provisional cancel is reading the post-save snapshot.
    rows = [...leader(4403)];
    line.observe(reading, rows);
    const midClaim = await line.forTask("B").claim({ pid: 4403, demand: large });
    // Provisional cancel pauses admission without giving a premature CANCELLED_GONE refusal.
    expect(midClaim).toMatchObject({ id: waitingB.id, state: "waiting" });

    // Refusal releases the provisional pause and immediately admits waitingB into the free capacity.
    gate.resolve({ rows: null });
    await vi.advanceTimersByTimeAsync(200);
    await refusedB;
    expect(groupSignals).toEqual([]);
    const afterRefusal = await line.forTask("B").claim({ pid: 4403, demand: large });
    expect(afterRefusal).toMatchObject({ id: waitingB.id, state: "running" });

    // Second subcase: when the provisional cancel confirms while capacity opens, the run stays waiting and never starts.
    const gate2 = deferred<{
      rows: ProcessReading[] | null;
      names?: ReadonlyMap<number, string>;
    }>();
    let passCalls2 = 0;
    const rows2Ref = { rows: [...leader(4403), ...leader(4503)] as ProcessReading[] };
    const signals2: [number, Signal][] = [];
    const line2 = new LoadLine({
      stateFile: join(scratchDir("load-cancel-wait-2-"), "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => rows2Ref.rows,
      cancelPass: async () => {
        passCalls2++;
        if (passCalls2 === 1) return { rows: rows2Ref.rows };
        return gate2.promise;
      },
      groupExists: (group) => rows2Ref.rows.some((row) => row.group === group),
      stopGroup: (group, signal) => {
        signals2.push([group, signal]);
        rows2Ref.rows = rows2Ref.rows.filter((row) => row.group !== group);
      },
      stopOutside: () => {},
    });
    lines.push(line2);
    line2.observe(reading, rows2Ref.rows);
    await line2.forTask("B").claim({ pid: 4403, demand: small });
    const wC = await line2.forTask("C").claim({ pid: 4503, demand: large });
    expect(wC.state).toBe("waiting");
    if (!wC.id) throw new Error("wC holds a place");
    const cancelC = line2.forTask("C").cancel(wC.id);
    await overSaved(line2);
    await vi.advanceTimersByTimeAsync(50);
    rows2Ref.rows = [...leader(4503)];
    line2.observe(reading, rows2Ref.rows);
    expect(await line2.forTask("C").claim({ pid: 4503, demand: large })).toMatchObject({
      id: wC.id,
      state: "waiting",
    });
    gate2.resolve({ rows: rows2Ref.rows, names: new Map([[4503, "infinitary-load"]]) });
    await vi.advanceTimersByTimeAsync(300);
    expect(await cancelC).toEqual({ id: wC.id, state: "waiting", signal: "TERM" });
    expect(signals2).toEqual([[4503, "SIGTERM"]]);
  });

  it("spares a shared runtime's child after a failed name read and re-checks unnamed or exec'd programs", async () => {
    const f = await cancelling(
      [
        ...leader(4302),
        program(4303, 4302, 4302),
        program(5001, 4303, 5001),
        program(5002, 5001, 5002),
        program(5003, 4303, 5003),
      ],
      (_pid, signal) => signal === "SIGTERM",
      {
        cancelPass: async () => {
          // Before TERM: 5001 is unnamed while 5002 is named "sleep" and 5003 is "sh" (not a runtime);
          // after 5003 takes TERM: 5001 reports as dockerd in reverse row order, and 5003 has exec'd into dockerd.
          if (f.signals.length === 0)
            return {
              rows: f.table.rows,
              names: new Map([
                [4302, "infinitary-load"],
                [4303, "bash"],
                [5002, "sleep"],
                [5003, "sh"],
              ]),
            };
          f.table.rows = [
            program(5002, 5001, 5002),
            program(5001, 4303, 5001),
            program(5003, 4303, 5003),
          ];
          return {
            rows: f.table.rows,
            names: new Map([
              [5001, "dockerd"],
              [5002, "sleep"],
              [5003, "dockerd"],
            ]),
          };
        },
        runtimeWrites: async () => ({ inside: false, outside: true }),
      },
    );
    const answer = f.line.forTask("A").cancel(f.id);
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(6_500);
    expect(await answer).toEqual({
      id: f.id,
      state: "running",
      signal: "TERM",
      shared: [
        { pid: 5001, name: "dockerd" },
        { pid: 5003, name: "dockerd" },
      ],
    });
    // 5001 and 5002 took zero signals; 5003 took only TERM while still "sh" and was spared SIGKILL after exec.
    expect(f.signals).toEqual([[5003, "SIGTERM"]]);
  });

  it("names outside survivors when the group itself outlives its kill", async () => {
    const f = await cancelling([...leader(4302), program(5001, 4302, 5001)], () => true, {
      groupSurvives: () => true,
    });
    const answer = f.line.forTask("A").cancel(f.id);
    const refused = expect(answer).rejects.toThrow(
      `The run ${f.id} took a kill signal and its group has not ended yet. Programs it started outside its group are still running too: process 5001. Run infinitary-load-axi again to see whether it left the line.`,
    );
    await overSaved(f.line);
    await vi.advanceTimersByTimeAsync(7_500);
    await refused;
  });

  it("states in cancel help and answer which programs cancel reaches and which may still run", async () => {
    const cli = loadAxi("9.9.9-test", async () => ({
      call: async (_command, op) => {
        if (op === "load.cancel")
          return {
            kind: "answer",
            answer: {
              data: {
                id: "run-1",
                state: "running",
                signal: "TERM",
                shared: [{ pid: 5001, name: "dockerd" }],
              },
            },
          };
        return { kind: "answer", answer: { data: {} } };
      },
    }));
    const help = commandHelpAnswer(cli, "cancel", false);
    expect(help).toContain("still tied to the run");
    expect(help).toContain("shared virtual machine or container runtime");
    expect(help).toContain("refuses without signalling anything");
    expect(help).toContain("on a Mac a detached server whose starter ended");
    expect(help).toContain("on Linux one orphaned after the run's own program ended");

    const cancel = await answerTaskAxiCommand(cli, ["cancel", "run-1"]);
    expect(cancel?.exitCode).toBe(0);
    expect(cancel?.stdout).toContain("left[1]: 5001");
    expect(cancel?.stdout).toContain("Left shared runtime still running: dockerd (process 5001).");
    expect(cancel?.stdout).toContain("A cancel reaches only programs still tied to the run:");
  });
});
