import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import type { Forge } from "../forge";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import {
  MAIN_STATE_READ_MS,
  parseMainState,
  RELEASE_TURN_MS,
  RELEASE_WAVE,
  RedMain,
} from "./redMain";
import type { TypedWake } from "./wakes";

const TEST = "__tests__/print/print-packet.test.ts";
const RED = {
  title: "MAIN_STATE=red",
  body: `MAIN_STATE=red\n\n- workflow: money-pg.yml\n  - failing: ${TEST}\n`,
};
const GREEN = { title: "MAIN_STATE=green", body: "MAIN_STATE=green" };

function setup(count: number, origin = "https://github.com/Aerolot-ai/aerocrm.git") {
  const tasks = new TaskService({ db: freshDatabase(), strict: true });
  for (let n = 0; n < count; n += 1)
    seedTask(tasks, {
      id: `t${n}`,
      title: `Feature ${n}`,
      status: "running",
      repoId: "r",
      repoDir: "/r",
    });
  let now = 1_000_000;
  let issue: { title: string; body: string } = RED;
  const calls: string[] = [];
  const forge = {
    api: {
      call: async (_method: string, path: string) => {
        calls.push(path);
        return { status: 200, body: JSON.stringify(issue) };
      },
    },
  } as unknown as Forge;
  const steers: { taskId: string; wake: TypedWake }[] = [];
  let off = false;
  const red = new RedMain({
    tasks,
    repos: { get: () => ({ origin, path: "/r", delivery: "direct-pr" }) } as never,
    forgeFor: () => forge,
    off: () => off,
    steer: (taskId, wake) => steers.push({ taskId, wake }),
    now: () => now,
  });
  return {
    tasks,
    red,
    calls,
    steers,
    setIssue: (next: typeof issue) => {
      issue = next;
    },
    pass: (ms: number) => {
      now += ms;
    },
    turnOff: () => {
      off = true;
    },
  };
}

const fixTasks = (tasks: TaskService) => tasks.list().filter((record) => record.testPath === TEST);

describe("parseMainState", () => {
  it("reads the state from the title and the failing tests from the body", () => {
    expect(parseMainState(RED)).toEqual({ state: "red", failing: [TEST] });
    expect(parseMainState(GREEN)).toEqual({ state: "green", failing: [] });
    expect(parseMainState({ title: "something else" }).state).toBe("unknown");
  });
});

describe("RedMain", () => {
  it("holds a push on a red main and tells the task not to fix main", async () => {
    const { red, tasks, steers } = setup(1);
    await red.sweep();
    expect(steers).toEqual([
      { taskId: "t0", wake: { facts: { kind: "red-main", state: "held", failing: [TEST] } } },
    ]);
    const refusal = await red.refusal(tasks.get("t0") as never);
    expect(refusal).toMatch(/^Held: this project's main branch is red/);
    expect(refusal).toContain("do not fix main's failure in your branch");
    // Told once: the next tick does not steer it again.
    await red.sweep();
    expect(steers).toHaveLength(1);
  });

  it("lets the failing test's fix task push on a red main", async () => {
    const { red, tasks } = setup(1);
    await red.sweep();
    const [fix] = fixTasks(tasks);
    expect(fix).toBeDefined();
    expect(await red.refusal(fix as never)).toBeUndefined();
  });

  it("files one fix task per failing test, never a second", async () => {
    const { red, tasks, pass } = setup(2);
    await red.sweep();
    pass(MAIN_STATE_READ_MS);
    await red.sweep();
    const fixes = fixTasks(tasks);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.title).toBe(`Fix main: ${TEST}`);
  });

  it("reads the state issue at most once a minute", async () => {
    const { red, calls, pass } = setup(1);
    await red.sweep();
    await red.refusal({ id: "t0", repoId: "r", testPath: null });
    expect(calls).toEqual(["/repos/Aerolot-ai/aerocrm/issues/1582"]);
    pass(MAIN_STATE_READ_MS);
    await red.sweep();
    expect(calls).toHaveLength(2);
  });

  it("releases at most five held branches at once on a green main", async () => {
    const { red, tasks, steers, setIssue, pass } = setup(20);
    await red.sweep();
    expect(steers).toHaveLength(20);
    steers.length = 0;
    setIssue(GREEN);
    pass(MAIN_STATE_READ_MS);
    await red.sweep();
    const released = steers.map((steer) => steer.taskId);
    expect(released).toHaveLength(RELEASE_WAVE);
    expect(steers.every((steer) => steer.wake.facts.kind === "red-main")).toBe(true);
    // A task still waiting for its turn is refused; a released one goes on.
    expect(await red.refusal(tasks.get("t19") as never)).toMatch(/^Held: main is green again/);
    expect(await red.refusal(tasks.get(released[0] as string) as never)).toBeUndefined();
    // Its spent turn frees one place for the next tick, never more.
    steers.length = 0;
    await red.sweep();
    expect(steers).toHaveLength(1);
    // A turn left unused frees its place after its time.
    steers.length = 0;
    pass(RELEASE_TURN_MS);
    await red.sweep();
    expect(steers).toHaveLength(RELEASE_WAVE);
  });

  it("holds nothing in a project that publishes no main state, or with the setting off", async () => {
    const other = setup(1, "https://github.com/someone/else.git");
    expect(await other.red.refusal(other.tasks.get("t0") as never)).toBeUndefined();
    await other.red.sweep();
    expect(other.calls).toEqual([]);
    const off = setup(1);
    off.turnOff();
    expect(await off.red.refusal(off.tasks.get("t0") as never)).toBeUndefined();
    await off.red.sweep();
    expect(off.calls).toEqual([]);
    expect(fixTasks(off.tasks)).toEqual([]);
  });
});
