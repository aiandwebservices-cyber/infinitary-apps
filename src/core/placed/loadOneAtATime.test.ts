import { join } from "node:path";
import type { ComputerResourcesView, ResourceObservation } from "@shared/resources";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLoadJournal } from "../../../tests/helpers/loadJournal";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { TypedWake } from "../orchestrator/wakes";
import type { TaskRecord } from "../storage/taskRecords";
import { ComputerLoads } from "./computerLoads";
import { attachComputerNotices } from "./computerNotices";
import { finishedTask, LineBlocked } from "./leftBehindNotices";
import { LINE_WAIT_BOUND_MS } from "./lineWait";
import { LoadLine, UNCOLLECTED_MS, workLoadLine } from "./loadLine";
import { type ProcessReading, processesFromPs } from "./processResources";
import { QUIET_RUN_BOUND_MS, QuietRun } from "./quietRun";
import { WaitingMoves } from "./waitingMoves";

// Outside request #2983: checks that must not overlap go one at a time, and a waiting one keeps
// its place in line without holding processors or memory until it starts (docs/heavy-runs.md,
// "Runs that go one at a time").

const GIB = 1024 ** 3;
// The plan's worked 14-core Mac case that loadLineOrder.test.ts also reads.
const reading: Extract<ResourceObservation, { status: "sampled" }> = {
  epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
  sequence: 1,
  status: "sampled",
  sampleMs: 2000,
  cpu: { logicalCpus: 14, idleFraction: 9.5 / 14 },
  memory: {
    totalBytes: 24 * GIB,
    freeBytes: 16 * GIB,
    availableBytes: 16 * GIB,
    memoryPressure: "normal",
  },
};
const pressed = { ...reading, memory: { ...reading.memory, memoryPressure: "warning" as const } };
/** Recorded Mac rows: a wrapper leading its run's group, and the program it started. */
const group = (pid: number): ProcessReading[] =>
  processesFromPs(`${pid} 1 ${pid} 0:00.03 3100 Tue Nov  3 21:25:10 2026
${pid + 1} ${pid} ${pid} 0:00.02 2800 Tue Nov  3 21:25:11 2026
`) ?? [];
/** Recorded Mac rows with selectable CPU time for quiet-stretch notice tests. */
const quietGroup = (pid: number, cpuTime: string): ProcessReading[] =>
  processesFromPs(`  ${pid - 1}  4210  4210 0:00.02  2800 Tue Nov  3 21:25:10 2026
${pid}  ${pid - 1}  ${pid} ${cpuTime}  3100 Tue Nov  3 21:25:10 2026
`) ?? [];
const NAME = "staging-check";

const lines: LoadLine[] = [];
afterEach(async () => {
  for (const line of lines.splice(0)) {
    line.dispose();
    await line.written();
  }
});

type Ask = { pid: number; cpu: number; memoryBytes?: number; name?: string };

function setup(
  folder = scratchDir("one-at-a-time-line-"),
  options: {
    scheduler?: () => boolean;
    priority?: (taskId: string) => number | undefined;
  } = {},
) {
  const clock = { now: 0 };
  const overrides = new Set<string>();
  let rows: ProcessReading[] = [];
  let unreadable = false;
  const open = () => {
    const line = new LoadLine({
      stateFile: join(folder, "holds.json"),
      now: () => clock.now,
      wallClock: () => clock.now,
      processes: async () => (unreadable ? null : rows),
      groupExists: () => true,
      overridden: (taskId) => overrides.has(taskId),
      ...options,
    });
    lines.push(line);
    return line;
  };
  let line = open();
  return {
    clock,
    overrides,
    setUnreadable: (value: boolean) => {
      unreadable = value;
    },
    ask: (taskId: string, { pid, cpu, memoryBytes = GIB, name }: Ask, parent?: string) => {
      if (!rows.some((row) => row.pid === pid)) rows = [...rows, ...group(pid)];
      return line.forTask(taskId).claim({
        pid,
        demand: { cpu, memoryBytes },
        ...(name === undefined ? {} : { oneAtATime: name }),
        ...(parent === undefined ? {} : { parent }),
      });
    },
    end: (pid: number) => {
      rows = rows.filter((row) => row.group !== pid);
    },
    /** The program ends while a process it started lives on in its group. */
    exit: (pid: number) => {
      rows = rows.filter((row) => row.pid !== pid);
    },
    restart: async () => {
      line.dispose();
      await line.written();
      line = open();
    },
    read: (observation: ResourceObservation = reading) => line.observe(observation, rows),
    reconsider: () => line.reconsider(),
    journal: () => readLoadJournal(folder),
    states: () =>
      Object.fromEntries(line.snapshot().runs.map((run) => [run.taskId, run.state] as const)),
    waits: () =>
      line
        .snapshot()
        .runs.filter((run) => run.state === "waiting")
        .map((run) => [run.taskId, run.ahead, run.reason]),
  };
}

describe("runs that share a one-at-a-time name", () => {
  // Bounded check: every order of 4 events over three runs of three tasks - two of one
  // name and one of none - each run asking, ending, or exiting with a process left behind, the
  // app restarting, and memory pressure coming and going, on the real line. Together the first
  // named run and the unnamed one take all the room, so a waiting named run that reserved
  // anything, or held the line, would keep the unnamed one from starting.
  it("goes one at a time in the order asked, and keeps no other run waiting, in every order of 4 events", async () => {
    const roomForFour = { ...reading, cpu: { ...reading.cpu, idleFraction: 5 / 14 } };
    const runs: Record<string, Ask> = {
      A: { pid: 4302, cpu: 2, name: NAME },
      B: { pid: 4402, cpu: 1, name: NAME },
      C: { pid: 4502, cpu: 2 },
    };
    type State = "waiting" | "running" | "left";
    type Event = readonly ["ask" | "end" | "exit", string] | readonly ["restart" | "pressure"];
    /** What the rule expects: each asked run in the order it asked, and whether memory is short. */
    type Expected = { asked: [string, State][]; pressure: boolean };
    const expectedAfter = ({ asked, pressure }: Expected, [event, run]: Event): Expected => {
      const next: Expected = {
        asked: asked
          .filter(([id]) => !(event === "end" && id === run))
          .map(([id, state]) => [id, event === "exit" && id === run ? "left" : state]),
        pressure: event === "pressure" ? !pressure : pressure,
      };
      if (event === "ask" && run) next.asked.push([run, "waiting"]);
      if (next.pressure) return next;
      for (const entry of next.asked) {
        const named = entry[0] !== "C";
        const going = next.asked.some(([id, state]) => id !== "C" && state === "running");
        if (entry[1] === "waiting" && !(named && going)) entry[1] = "running";
      }
      return next;
    };
    const possible = (expected: Expected, seen: ReadonlySet<string>): Event[] => [
      ...Object.keys(runs)
        .filter((id) => !seen.has(id))
        .map((id) => ["ask", id] as const),
      ...expected.asked.map(([id]) => ["end", id] as const),
      ...expected.asked
        .filter(([, state]) => state === "running")
        .map(([id]) => ["exit", id] as const),
      ["pressure"] as const,
      ...(expected.asked.length ? [["restart"] as const] : []),
    ];
    const orders: Event[][] = [];
    const walk = (events: Event[], expected: Expected, seen: ReadonlySet<string>) => {
      if (events.length === 4) {
        orders.push(events);
        return;
      }
      for (const event of possible(expected, seen))
        walk(
          [...events, event],
          expectedAfter(expected, event),
          event[0] === "ask" ? new Set([...seen, event[1]]) : seen,
        );
    };
    walk([], { asked: [], pressure: false }, new Set());
    const folder = scratchDir("one-at-a-time-orders-");
    let waitedByName = 0;
    for (const [index, events] of orders.entries()) {
      const f = setup(join(folder, String(index)));
      f.read(roomForFour);
      let expected: Expected = { asked: [], pressure: false };
      for (const event of events) {
        f.clock.now += 2_000;
        const [kind, id] = event;
        const run = id === undefined ? undefined : runs[id];
        if (kind === "restart") await f.restart();
        else if (id && run && kind === "ask") await f.ask(id, run);
        else if (run && kind === "end") f.end(run.pid);
        else if (run && kind === "exit") f.exit(run.pid);
        expected = expectedAfter(expected, event);
        f.read(expected.pressure ? { ...pressed, cpu: roomForFour.cpu } : roomForFour);
        expect(f.states(), JSON.stringify(events)).toEqual(
          Object.fromEntries(
            expected.asked.map(([each, state]) => [each, state === "left" ? "running" : state]),
          ),
        );
        if (!expected.pressure && expected.asked.some(([, state]) => state === "waiting"))
          waitedByName++;
      }
      for (const line of lines.splice(0)) {
        line.dispose();
        await line.written();
      }
    }
    expect(orders.length).toBeGreaterThan(500);
    expect(waitedByName).toBeGreaterThan(0);
  }, 25_000);

  it.each([false, true])(
    "keeps a run waiting for its name out of the 5-minute passing window, app restarted: %s",
    async (restarted) => {
      const f = setup();
      f.read();
      // 7.6 processors to give: X and A leave 1.6, so B waits for its name and C for room.
      await f.ask("X", { pid: 4202, cpu: 2 });
      await f.ask("A", { pid: 4302, cpu: 4, name: NAME });
      await f.ask("B", { pid: 4402, cpu: 6, name: NAME });
      await f.ask("C", { pid: 4502, cpu: 7 });
      expect(f.waits()).toEqual([
        ["B", 1, "line"],
        ["C", 0, "capacity"],
      ]);
      f.clock.now = 20 * 60_000;
      if (restarted) await f.restart();
      f.read();
      // C, not B, was first in line for those 20 minutes, so no smaller run passes it any more.
      await f.ask("D", { pid: 4602, cpu: 1 });
      expect(f.states()).toMatchObject({ C: "waiting", D: "waiting" });
      // B is first only now and 0.4 processors short, so its own window begins and D passes it.
      f.end(4302);
      f.end(4502);
      f.read();
      expect(f.states()).toEqual({ X: "running", B: "waiting", D: "running" });
    },
  );

  it("lets no smaller run pass an earlier one of its name, unless the captain's override does", async () => {
    const f = setup();
    f.read();
    await f.ask("other", { pid: 4302, cpu: 4 });
    await f.ask("first", { pid: 4402, cpu: 6, name: NAME });
    await f.ask("small", { pid: 4502, cpu: 1, name: NAME });
    await f.ask("unnamed", { pid: 4602, cpu: 1 });
    expect(f.states()).toEqual({
      other: "running",
      first: "waiting",
      small: "waiting",
      unnamed: "running",
    });
    f.overrides.add("small");
    f.reconsider();
    expect(f.states()).toMatchObject({ first: "waiting", small: "running" });
    // An override passes the wait for room, never the run going under the name.
    f.overrides.add("first");
    f.reconsider();
    expect(f.states()).toMatchObject({ first: "waiting", small: "running" });
    f.end(4502);
    f.read();
    expect(f.states()).toMatchObject({ first: "running" });
  });

  it("refuses a run inside another whose hold does not carry its name, and a changed name", async () => {
    const f = setup();
    f.read();
    const plain = await f.ask("plain", { pid: 4302, cpu: 2 });
    const named = await f.ask("named", { pid: 4402, cpu: 2, name: NAME });
    const other = await f.ask("other", { pid: 4502, cpu: 2, name: "other-check" });
    await expect(f.ask("plain", { pid: 4303, cpu: 1, name: NAME }, plain.id)).rejects.toThrow(
      `Give --one-at-a-time ${NAME} to the outer infinitary-load-axi run instead; nothing started.`,
    );
    await expect(f.ask("other", { pid: 4503, cpu: 1, name: NAME }, other.id)).rejects.toThrow(
      `under other-check, not ${NAME}`,
    );
    expect(await f.ask("named", { pid: 4403, cpu: 1, name: NAME }, named.id)).toMatchObject({
      id: named.id,
      state: "running",
    });
    await expect(f.ask("named", { pid: 4402, cpu: 2 })).rejects.toThrow(
      "already declared a different hold",
    );

    // On an unreadable process table, the same name keeps the existing hold and a changed name does not.
    const waiting = await f.ask("waiter", { pid: 4602, cpu: 1, name: NAME });
    expect(waiting.state).toBe("waiting");
    f.setUnreadable(true);
    expect(await f.ask("waiter", { pid: 4602, cpu: 1, name: NAME })).toMatchObject({
      id: waiting.id,
      state: "waiting",
      reason: "unavailable",
    });
    expect(await f.ask("waiter", { pid: 4602, cpu: 1, name: "other-check" })).toEqual({
      state: "waiting",
      ahead: 0,
      reason: "unavailable",
    });
  });

  it("keeps runs of one name one at a time even when the resource scheduler is off", async () => {
    const f = setup(undefined, { scheduler: () => false });
    // No reading at all, then critical pressure: neither holds back runs when the scheduler is off.
    const first = await f.ask("first", { pid: 4302, cpu: 8, memoryBytes: 200 * GIB, name: NAME });
    f.read(pressed);
    const second = await f.ask("second", { pid: 4402, cpu: 8, memoryBytes: 200 * GIB, name: NAME });
    const otherName = await f.ask("otherName", { pid: 4502, cpu: 8, name: "other-check" });
    const unnamed = await f.ask("unnamed", { pid: 4602, cpu: 8 });
    expect([first.state, second.state, otherName.state, unnamed.state]).toEqual([
      "running",
      "waiting",
      "running",
      "running",
    ]);
    expect(second).toMatchObject({
      state: "waiting",
      ahead: 1,
      reason: "line",
      oneAtATime: NAME,
    });
    expect(second).not.toHaveProperty("large");

    f.end(4302);
    f.read(pressed);
    expect(f.states()).toEqual({
      second: "running",
      otherName: "running",
      unnamed: "running",
    });
    const admits = (await f.journal()).filter((entry) => entry.event === "admit");
    expect(admits.map((entry) => [entry.taskId, entry.basis])).toEqual([
      ["first", "scheduler-off"],
      ["otherName", "scheduler-off"],
      ["unnamed", "scheduler-off"],
      ["second", "scheduler-off"],
    ]);
  });

  it("starts waiting runs of one name in priority order once the going run ends", async () => {
    const priorities = new Map([["urgent", 0]]);
    const f = setup(undefined, { priority: (taskId) => priorities.get(taskId) });
    f.read();
    await f.ask("going", { pid: 4302, cpu: 2, name: NAME });
    await f.ask("normal", { pid: 4402, cpu: 1, name: NAME });
    await f.ask("urgent", { pid: 4502, cpu: 1, name: NAME });
    expect(f.waits()).toEqual([
      ["normal", 2, "line"],
      ["urgent", 1, "line"],
    ]);
    f.end(4302);
    f.read();
    expect(f.states()).toEqual({
      normal: "waiting",
      urgent: "running",
    });
  });

  it("still wakes on a quiet holder and offers a 30-minute move card for an Automatic task when the scheduler is off", async () => {
    const folder = scratchDir("one-at-a-time-scheduler-off-notices-");
    const clock = { now: 0 };
    let schedulerOn = false;
    let rows: ProcessReading[] = [
      ...quietGroup(5102, "0:00.03"),
      ...quietGroup(5202, "0:00.03"),
      ...quietGroup(5302, "0:00.03"),
    ];
    const line = new LoadLine({
      stateFile: join(folder, "holds.json"),
      now: () => clock.now,
      wallClock: () => clock.now,
      processes: async () => rows,
      groupExists: () => true,
      scheduler: () => schedulerOn,
    });
    lines.push(line);

    let snapshots = 0;
    const view = (): ComputerResourcesView => ({
      computers: [
        {
          computerId: null,
          // i18n-exempt: test computer label
          label: "Build box",
          reading: { status: "fresh", ageMs: 0, memoryUsedBytes: 8 * GIB, observation: reading },
          load: { status: "fresh", ...line.snapshot() },
        },
        {
          computerId: "spare",
          // i18n-exempt: test computer label
          label: "Spare box",
          reading: { status: "fresh", ageMs: 0, memoryUsedBytes: 8 * GIB, observation: reading },
          load: { status: "fresh", runs: [] },
        },
      ],
    });
    const records = new Map<string, TaskRecord>([
      ["holder", { id: "holder", key: "T-1", status: "active", priority: 2 } as TaskRecord],
      ["waiter", { id: "waiter", key: "T-2", status: "active", priority: 2 } as TaskRecord],
      ["waiter2", { id: "waiter2", key: "T-3", status: "active", priority: 2 } as TaskRecord],
    ]);
    const notified: TypedWake[] = [];
    const steered: { taskId: string; wake: TypedWake }[] = [];
    const autoMoved: string[] = [];
    const sweeps: Promise<void>[] = [];
    let observeView: ((next: ComputerResourcesView) => void) | undefined;

    attachComputerNotices(
      {
        attachPressure: (observe) => {
          observeView = observe;
        },
        computerResourceFeed: {
          snapshot: () => {
            snapshots += 1;
            return view();
          },
        },
        computerResources: { acknowledgeDisk: () => {} },
      },
      {
        tasks: {
          get: (id) => records.get(id),
          resolve: (id) => records.get(id),
          leftoverNotes: () => [],
          resolveLeftoverNote: () => {},
          note: () => {},
          noteProgress: () => {},
          together: (run) => run(),
        },
        here: { list: async () => ({ stops: [], programs: [], runs: [], kept: [] }) },
        moves: {
          readMoveOptions: async () => ({
            ok: true,
            from: "this-mac",
            destinations: [{ id: "spare", name: "Spare box" }],
          }),
          eligibility: { moveWouldWaitFor: () => [] },
        },
        work: {
          ask: async () => undefined,
          inReach: () => true,
          takesCurrentWork: () => true,
        },
        notify: (wake) => {
          notified.push(wake);
        },
        steer: (taskId, wake) => {
          steered.push({ taskId, wake });
        },
        steerOverAsk: () => {},
        inbox: {
          wokenNames: () => [],
          wokenTimes: () => [],
          recordOnce: () => true,
          woken: () => false,
        },
        broadcast: () => {},
        waitingMoves: (reach) => {
          const sweep = new WaitingMoves({
            ...reach,
            now: () => clock.now,
            task: (id) => records.get(id),
            active: () => [...records.values()],
            automatic: () => true,
            kept: () => false,
            movable: () => true,
            clear: () => true,
            choose: async (_record, to) => to[0] ?? "stays",
            asked: () => {},
            move: async (taskId) => {
              autoMoved.push(taskId);
              return { ok: true, text: "" };
            },
          });
          return {
            movesItself: (taskId, computerId, schedulerOff) =>
              sweep.movesItself(taskId, computerId, schedulerOff),
            observe: (next) => {
              const run = sweep.observe(next);
              sweeps.push(run);
              return run;
            },
          };
        },
      },
    );
    await Promise.all(sweeps.splice(0));

    line.observe(reading, rows);
    const first = await line
      .forTask("holder")
      .claim({ pid: 5102, demand: { cpu: 2, memoryBytes: GIB }, oneAtATime: NAME });
    const second = await line
      .forTask("waiter")
      .claim({ pid: 5202, demand: { cpu: 2, memoryBytes: GIB }, oneAtATime: NAME });
    const third = await line
      .forTask("waiter2")
      .claim({ pid: 5302, demand: { cpu: 2, memoryBytes: GIB }, oneAtATime: NAME });
    expect([first.state, second.state, third.state]).toEqual(["running", "waiting", "waiting"]);
    expect(line.snapshot().scheduler).toBe("off");

    // Record initial CPU time, establish a working baseline so quiet time begins, then stay quiet for 10 minutes.
    clock.now = 2_000;
    line.observe(reading, rows);
    clock.now = 4_000;
    rows = [
      ...quietGroup(5102, "0:01.03"),
      ...quietGroup(5202, "0:00.03"),
      ...quietGroup(5302, "0:00.03"),
    ];
    line.observe(reading, rows);
    clock.now = 4_000 + QUIET_RUN_BOUND_MS;
    rows = [
      ...quietGroup(5102, "0:02.03"),
      ...quietGroup(5202, "0:00.03"),
      ...quietGroup(5302, "0:00.03"),
    ];
    line.observe(reading, rows);
    observeView?.(view());
    await Promise.all(sweeps.splice(0));
    expect(steered).toContainEqual(
      expect.objectContaining({
        taskId: "holder",
        wake: expect.objectContaining({
          facts: expect.objectContaining({
            kind: "heavy-run-quiet",
            hold: first.id,
            waiting: 2,
          }),
        }),
      }),
    );

    // At 30 minutes, WaitingMoves completes a real sweep and leaves the scheduler-off box alone,
    // while LineWait offers both Automatic waiters without rebuilding snapshots per waiter.
    clock.now = LINE_WAIT_BOUND_MS;
    line.observe(reading, rows);
    snapshots = 0;
    observeView?.(view());
    await Promise.all(sweeps.splice(0));
    await vi.waitFor(() => {
      expect(notified).toContainEqual(
        expect.objectContaining({
          facts: expect.objectContaining({
            kind: "line-wait",
            computerId: null,
            movable: expect.arrayContaining([
              expect.objectContaining({ taskId: "waiter", key: "T-2" }),
              expect.objectContaining({ taskId: "waiter2", key: "T-3" }),
            ]),
          }),
        }),
      );
    });
    expect(autoMoved).toEqual([]);
    // 1 snapshot in WaitingMoves.next + 2 in LineWait.publish (waits + lineRoom); 0 per waiter in isKept/movesItself.
    expect(snapshots).toBe(3);

    // With the scheduler back on, LineWait skips both Automatic waiters with 0 snapshot rebuilds inside isKept.
    schedulerOn = true;
    snapshots = 0;
    const onView = view();
    observeView?.(onView);
    expect(snapshots).toBe(0);
    await Promise.all(sweeps.splice(0));
  });

  it.each([true, false])(
    "wakes only the quiet run holding a --one-at-a-time name, not an unrelated quiet run, with scheduler on: %s",
    async (schedulerOn) => {
      const folder = scratchDir("one-at-a-time-quiet-scope-");
      const clock = { now: 0 };
      let rows: ProcessReading[] = [
        ...quietGroup(6102, "0:00.03"),
        ...quietGroup(6202, "0:00.03"),
        ...quietGroup(6302, "0:00.03"),
        ...quietGroup(6402, "0:00.03"),
        ...quietGroup(6502, "0:00.03"),
      ];
      const line = new LoadLine({
        stateFile: join(folder, "holds.json"),
        now: () => clock.now,
        wallClock: () => clock.now,
        processes: async () => rows,
        groupExists: () => true,
        scheduler: () => schedulerOn,
      });
      lines.push(line);
      const steered: { taskId: string; wake: TypedWake }[] = [];
      const quiet = new QuietRun({
        open: () => true,
        woken: () => false,
        steer: (taskId, wake) => steered.push({ taskId, wake }),
      });
      const view = (): ComputerResourcesView => ({
        computers: [
          {
            computerId: null,
            // i18n-exempt: test computer label
            label: "Build box",
            reading: { status: "fresh", ageMs: 0, observation: reading },
            load: { status: "fresh", ...line.snapshot() },
          },
        ],
      });

      line.observe(reading, rows);
      const holder = await line
        .forTask("holder")
        .claim({ pid: 6102, demand: { cpu: 1, memoryBytes: GIB }, oneAtATime: NAME });
      const unrelated = await line
        .forTask("unrelated")
        .claim({ pid: 6202, demand: { cpu: 1, memoryBytes: GIB } });
      const otherNamed = await line
        .forTask("otherNamed")
        .claim({ pid: 6302, demand: { cpu: 1, memoryBytes: GIB }, oneAtATime: "other-check" });
      const waiter = await line
        .forTask("waiter")
        .claim({ pid: 6402, demand: { cpu: 1, memoryBytes: GIB }, oneAtATime: NAME });
      expect([holder.state, unrelated.state, otherNamed.state, waiter.state]).toEqual([
        "running",
        "running",
        "running",
        "waiting",
      ]);
      // The host snapshot names the holder, while task reads and claims omit waitingFor.
      expect(line.snapshot().runs.find((run) => run.taskId === "waiter")?.waitingFor).toBe(
        holder.id,
      );
      expect(waiter).not.toHaveProperty("waitingFor");
      expect(line.forTask("waiter").read().runs[0]).not.toHaveProperty("waitingFor");

      clock.now = 2_000;
      line.observe(reading, rows);
      clock.now = 4_000;
      rows = [
        ...quietGroup(6102, "0:01.03"),
        ...quietGroup(6202, "0:01.03"),
        ...quietGroup(6302, "0:01.03"),
        ...quietGroup(6402, "0:00.03"),
        ...quietGroup(6502, "0:00.03"),
      ];
      line.observe(reading, rows);
      clock.now = 4_000 + QUIET_RUN_BOUND_MS;
      rows = [
        ...quietGroup(6102, "0:02.03"),
        ...quietGroup(6202, "0:02.03"),
        ...quietGroup(6302, "0:02.03"),
        ...quietGroup(6402, "0:00.03"),
        ...quietGroup(6502, "0:00.03"),
      ];
      line.observe(reading, rows);
      quiet.observe(view());

      expect(steered).toEqual([
        {
          taskId: "holder",
          wake: expect.objectContaining({
            facts: expect.objectContaining({
              kind: "heavy-run-quiet",
              hold: holder.id,
              waiting: 1,
            }),
          }),
        },
      ]);

      if (schedulerOn) {
        // Once an unnamed run waits for room, unrelated quiet runs hear only the room waiter.
        const roomWaiter = await line
          .forTask("roomWaiter")
          .claim({ pid: 6502, demand: { cpu: 7, memoryBytes: GIB } });
        expect(roomWaiter.state).toBe("waiting");
        expect(line.snapshot().runs.find((run) => run.taskId === "roomWaiter")?.waitingFor).toBe(
          undefined,
        );
        quiet.observe(view());
        expect(steered.slice(1)).toEqual([
          {
            taskId: "unrelated",
            wake: expect.objectContaining({
              facts: expect.objectContaining({
                kind: "heavy-run-quiet",
                hold: unrelated.id,
                waiting: 1,
              }),
            }),
          },
          {
            taskId: "otherNamed",
            wake: expect.objectContaining({
              facts: expect.objectContaining({
                kind: "heavy-run-quiet",
                hold: otherNamed.id,
                waiting: 1,
              }),
            }),
          },
        ]);
      }
    },
  );

  it.each([true, false])(
    "reports a finished task's leftover run only when a waiting run waits on it, with scheduler on: %s",
    async (schedulerOn) => {
      const f = setup(undefined, { scheduler: () => schedulerOn });
      f.read();
      const finishedHolder = await f.ask("finishedHolder", { pid: 7102, cpu: 1, name: NAME });
      const finishedUnrelated = await f.ask("finishedUnrelated", { pid: 7202, cpu: 1 });
      const waiter = await f.ask("waiter", { pid: 7302, cpu: 1, name: NAME });
      expect([finishedHolder.state, finishedUnrelated.state, waiter.state]).toEqual([
        "running",
        "running",
        "waiting",
      ]);
      if (!finishedHolder.id || !finishedUnrelated.id) throw new Error("Expected hold ids");
      const holderId = finishedHolder.id;
      const unrelatedId = finishedUnrelated.id;

      const records = new Map([
        ["finishedHolder", { id: "finishedHolder", key: "T-1", status: "done" as const }],
        ["finishedUnrelated", { id: "finishedUnrelated", key: "T-2", status: "done" as const }],
        ["waiter", { id: "waiter", key: "T-3", status: "active" as const }],
      ]);
      const wakes: TypedWake[] = [];
      const blocked = new LineBlocked({
        finished: finishedTask((id) => records.get(id)),
        leftBehind: async () => ({
          stops: [],
          programs: [],
          runs: [
            {
              task: "finishedHolder",
              key: "T-1",
              id: holderId,
              state: "running",
              demand: { cpu: 1, memoryBytes: GIB },
            },
            {
              task: "finishedUnrelated",
              key: "T-2",
              id: unrelatedId,
              state: "running",
              demand: { cpu: 1, memoryBytes: GIB },
            },
          ],
        }),
        notify: (wake) => wakes.push(wake),
      });
      const currentLine = lines.at(-1);
      if (!currentLine) throw new Error("Expected active LoadLine");
      const view = (): ComputerResourcesView => ({
        computers: [
          {
            computerId: null,
            // i18n-exempt: test computer label
            label: "Build box",
            reading: { status: "fresh", ageMs: 0, observation: reading },
            load: { status: "fresh", ...currentLine.snapshot() },
          },
        ],
      });

      blocked.observe(view());
      await new Promise((resolve) => setImmediate(resolve));
      expect(wakes).toEqual([
        expect.objectContaining({
          facts: expect.objectContaining({
            kind: "line-blocked",
            run: expect.objectContaining({ taskId: "finishedHolder", id: finishedHolder.id }),
            waiting: 1,
          }),
        }),
      ]);

      if (schedulerOn) {
        const roomWaiter = await f.ask("roomWaiter", { pid: 7402, cpu: 7 });
        expect(roomWaiter.state).toBe("waiting");
        blocked.observe(view());
        await new Promise((resolve) => setImmediate(resolve));
        expect(wakes).toHaveLength(2);
        expect(wakes[1]).toEqual(
          expect.objectContaining({
            facts: expect.objectContaining({
              kind: "line-blocked",
              run: expect.objectContaining({
                taskId: "finishedUnrelated",
                id: finishedUnrelated.id,
              }),
              waiting: 1,
            }),
          }),
        );
      }
    },
  );

  it("counts only waiting runs that would start when turning the scheduler off in ComputerLoads.runsWaiting", async () => {
    const priorities = new Map<string, number>();
    let schedulerOn = true;
    const f = setup(undefined, {
      scheduler: () => schedulerOn,
      priority: (taskId) => priorities.get(taskId),
    });
    const local = lines.at(-1);
    if (!local) throw new Error("Expected local LoadLine");

    // Remote work computer using the real wire answer, plus an older computer omitting waitingFor.
    const remoteFolder = scratchDir("one-at-a-time-remote-");
    let remoteRows: ProcessReading[] = [];
    const remote = workLoadLine({
      stateFile: join(remoteFolder, "holds.json"),
      now: () => 0,
      wallClock: () => 0,
      processes: async () => remoteRows,
      groupExists: () => true,
    });
    lines.push(remote.line);
    remote.line.observe(reading, remoteRows);
    const askRemote = async (taskId: string, pid: number, cpu: number, name?: string) => {
      remoteRows = [...remoteRows, ...group(pid)];
      return remote.line.forTask(taskId).claim({
        pid,
        demand: { cpu, memoryBytes: GIB },
        ...(name === undefined ? {} : { oneAtATime: name }),
      });
    };
    const olderSnapshot = {
      runs: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          taskId: "old-a",
          demand: { cpu: 1, memoryBytes: GIB },
          state: "waiting" as const,
          ahead: 0,
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          taskId: "old-b",
          demand: { cpu: 1, memoryBytes: GIB },
          state: "waiting" as const,
          ahead: 1,
        },
      ],
    };
    const brokenSnapshot = {
      runs: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          taskId: "bad-a",
          demand: { cpu: 1, memoryBytes: GIB },
          state: "waiting" as const,
          ahead: 0,
          waitingFor: "not-a-uuid",
        },
      ],
    };
    const loads = new ComputerLoads({
      local,
      work: {
        ask: async (deviceId, _channel, args) =>
          deviceId === "mini"
            ? remote.answer(args)
            : deviceId === "broken"
              ? brokenSnapshot
              : olderSnapshot,
        inReach: () => true,
        takesCurrentWork: () => true,
        onWorkDevice: () => () => {},
      },
      overrides: () => [],
      moving: () => [],
    });

    try {
      // 1. Holder going + two waiters of the same name: 0 would start when turning the scheduler off.
      f.read();
      const holder = await f.ask("holder", { pid: 8102, cpu: 2, name: NAME });
      const waiter1 = await f.ask("waiter1", { pid: 8202, cpu: 1, name: NAME });
      const waiter2 = await f.ask("waiter2", { pid: 8302, cpu: 1, name: NAME });
      expect([holder.state, waiter1.state, waiter2.state]).toEqual([
        "running",
        "waiting",
        "waiting",
      ]);
      expect(loads.runsWaiting(null)).toBe(0);

      // Remote computer holding a going named run and a named waiter succeeds and reports 0.
      const rHolder = await askRemote("r-holder", 8402, 2, NAME);
      const rWaiter = await askRemote("r-waiter", 8502, 1, NAME);
      expect([rHolder.state, rWaiter.state]).toEqual(["running", "waiting"]);
      expect(await loads.refresh("mini", true)).toBe(true);
      const miniReading = loads.read("mini");
      expect(miniReading?.status).toBe("fresh");
      expect(miniReading?.runs.find((run) => run.taskId === "r-waiter")).toMatchObject({
        state: "waiting",
        waitingFor: rHolder.id,
      });
      expect(loads.runsWaiting("mini")).toBe(0);

      // A remote snapshot with malformed waitingFor is rejected and never stored.
      expect(await loads.refresh("broken", true)).toBe(false);
      expect(loads.read("broken")).toBeUndefined();

      // Older computer without waitingFor still counts every waiting run.
      expect(await loads.refresh("older", true)).toBe(true);
      expect(loads.runsWaiting("older")).toBe(2);

      // Adding an unnamed run blocked by room makes the count 1 (leaving named waiters out).
      const roomWaiter = await f.ask("roomWaiter", { pid: 8602, cpu: 7 });
      expect(roomWaiter.state).toBe("waiting");
      expect(loads.runsWaiting(null)).toBe(1);

      // 2. Unheld names waiting under pressure: only the first waiter in line per name counts,
      // plus any unnamed waiter, matching the exact set that starts when the scheduler turns off.
      f.end(8102);
      f.end(8202);
      f.end(8302);
      f.end(8602);
      f.read(pressed);
      const first = await f.ask("first", { pid: 8702, cpu: 2, name: NAME });
      const second = await f.ask("second", { pid: 8802, cpu: 2, name: NAME });
      const other = await f.ask("other", { pid: 8902, cpu: 2, name: "other-check" });
      const plain = await f.ask("plain", { pid: 9002, cpu: 2 });
      expect([first.state, second.state, other.state, plain.state]).toEqual([
        "waiting",
        "waiting",
        "waiting",
        "waiting",
      ]);
      const byTask = () =>
        Object.fromEntries(local.snapshot().runs.map((run) => [run.taskId, run] as const));
      expect(byTask().first?.waitingFor).toBeUndefined();
      expect(byTask().second?.waitingFor).toBe(first.id);
      expect(byTask().other?.waitingFor).toBeUndefined();
      expect(byTask().plain?.waitingFor).toBeUndefined();
      expect(loads.runsWaiting(null)).toBe(3);

      // An urgent waiter joining behind takes the first spot for its name; the count stays 3.
      priorities.set("urgent", 0);
      const urgent = await f.ask("urgent", { pid: 9102, cpu: 2, name: NAME });
      expect(urgent.state).toBe("waiting");
      expect(byTask().urgent?.waitingFor).toBeUndefined();
      expect(byTask().first?.waitingFor).toBe(urgent.id);
      expect(byTask().second?.waitingFor).toBe(urgent.id);
      expect(loads.runsWaiting(null)).toBe(3);

      // Turning the scheduler off admits exactly those 3 runs, leaving first and second waiting on urgent.
      schedulerOn = false;
      f.reconsider();
      expect(f.states()).toEqual({
        first: "waiting",
        second: "waiting",
        other: "running",
        plain: "running",
        urgent: "running",
      });
      expect(byTask().first?.waitingFor).toBe(urgent.id);
      expect(byTask().second?.waitingFor).toBe(urgent.id);
      expect(loads.runsWaiting(null)).toBe(0);
    } finally {
      loads.dispose();
    }
  });

  it("excludes a lapsed named admission from QuietRun, LineBlocked and runsWaiting while keeping ordinary unavailable waits", async () => {
    const folder = scratchDir("one-at-a-time-lapsed-counts-");
    const clock = { now: 0 };
    let rows: ProcessReading[] = [
      ...quietGroup(9202, "0:00.03"),
      ...quietGroup(9302, "0:00.03"),
      ...quietGroup(9402, "0:00.03"),
    ];
    const line = new LoadLine({
      stateFile: join(folder, "holds.json"),
      now: () => clock.now,
      wallClock: () => clock.now,
      processes: async () => rows,
      groupExists: () => true,
    });
    lines.push(line);
    const loads = new ComputerLoads({
      local: line,
      work: {
        ask: async () => undefined,
        inReach: () => false,
        takesCurrentWork: () => false,
        onWorkDevice: () => () => {},
      },
      overrides: () => [],
      moving: () => [],
    });

    try {
      // No reading yet: named claim waits ungranted, then the first reading admits it untold.
      const lapsedClaim = await line
        .forTask("lapsed")
        .claim({ pid: 9202, demand: { cpu: 2, memoryBytes: GIB }, oneAtATime: NAME });
      expect(lapsedClaim.state).toBe("waiting");
      expect(loads.runsWaiting(null)).toBe(1);

      line.observe(reading, rows);
      expect(line.snapshot().runs.find((run) => run.taskId === "lapsed")?.state).toBe("running");

      // Advance past UNCOLLECTED_MS so the untold admission lapses with no other run of NAME.
      clock.now = UNCOLLECTED_MS;
      line.observe(reading, rows);
      const lapsedRun = line.snapshot().runs.find((run) => run.taskId === "lapsed");
      expect(lapsedRun).toMatchObject({
        state: "waiting",
        reason: "unavailable",
        lapsed: true,
      });
      expect(lapsedRun).not.toHaveProperty("waitingFor");
      expect(line.forTask("lapsed").read().runs[0]).not.toHaveProperty("lapsed");

      // An unrelated running hold starts, works, then goes quiet for 10 minutes.
      const unrelated = await line
        .forTask("unrelated")
        .claim({ pid: 9302, demand: { cpu: 1, memoryBytes: GIB } });
      expect(unrelated.state).toBe("running");
      if (!unrelated.id) throw new Error("Expected unrelated hold id");
      const unrelatedId = unrelated.id;

      clock.now += 2_000;
      line.observe(reading, rows);
      clock.now += 2_000;
      rows = [
        ...quietGroup(9202, "0:00.03"),
        ...quietGroup(9302, "0:01.03"),
        ...quietGroup(9402, "0:00.03"),
      ];
      line.observe(reading, rows);
      clock.now += QUIET_RUN_BOUND_MS;
      rows = [
        ...quietGroup(9202, "0:00.03"),
        ...quietGroup(9302, "0:02.03"),
        ...quietGroup(9402, "0:00.03"),
      ];
      line.observe(reading, rows);

      const view = (): ComputerResourcesView => ({
        computers: [
          {
            computerId: null,
            // i18n-exempt: test computer label
            label: "Build box",
            reading: { status: "fresh", ageMs: 0, observation: reading },
            load: { status: "fresh", ...line.snapshot() },
          },
        ],
      });
      const steered: TypedWake[] = [];
      const quiet = new QuietRun({
        open: () => true,
        woken: () => false,
        steer: (_taskId, wake) => steered.push(wake),
      });
      const blockedWakes: TypedWake[] = [];
      const records = new Map([
        ["unrelated", { id: "unrelated", key: "T-1", status: "done" as const }],
      ]);
      const blocked = new LineBlocked({
        finished: finishedTask((id) => records.get(id)),
        leftBehind: async () => ({
          stops: [],
          programs: [],
          runs: [
            {
              task: "unrelated",
              key: "T-1",
              id: unrelatedId,
              state: "running",
              demand: { cpu: 1, memoryBytes: GIB },
            },
          ],
        }),
        notify: (wake) => blockedWakes.push(wake),
      });

      // The lapsed named run is excluded from QuietRun, LineBlocked, and runsWaiting.
      quiet.observe(view());
      blocked.observe(view());
      await new Promise((resolve) => setImmediate(resolve));
      expect(steered).toEqual([]);
      expect(blockedWakes).toEqual([]);
      expect(loads.runsWaiting(null)).toBe(0);

      // An ordinary unavailable-reading wait is still counted by all three.
      clock.now += 120_000;
      const ordinary = await line
        .forTask("ordinary")
        .claim({ pid: 9402, demand: { cpu: 1, memoryBytes: GIB } });
      expect(ordinary).toMatchObject({ state: "waiting", reason: "unavailable" });
      expect(ordinary).not.toHaveProperty("lapsed");
      expect(line.snapshot().runs.find((run) => run.taskId === "ordinary")).not.toHaveProperty(
        "lapsed",
      );
      expect(loads.runsWaiting(null)).toBe(1);
      quiet.observe(view());
      blocked.observe(view());
      await new Promise((resolve) => setImmediate(resolve));
      expect(steered).toHaveLength(1);
      expect(steered[0]?.facts).toMatchObject({ kind: "heavy-run-quiet", waiting: 1 });
      expect(blockedWakes).toHaveLength(1);
      expect(blockedWakes[0]?.facts).toMatchObject({ kind: "line-blocked", waiting: 1 });
    } finally {
      loads.dispose();
    }
  });
});
