import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { openInMemoryDatabase } from "../storage/db";
import { keptLoadRunOf } from "../tasks/keptLoadRuns";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { ComputerLoads } from "./computerLoads";
import type { LoadLine } from "./loadLine";
import { placesDueOn, placesHeld } from "./movedPlaces";
import { workLoadLine } from "./workLoadLine";

// INF-15034: a run's kept place goes to a computer that runs work in the
// `places` field of the load order (`load-moved-places.md`), an additive
// change: a computer without it is sent none and answers as before, and a
// line answering a home without it names nothing placed.
// Fixture: a task on the Mac mini whose run left that computer's line for a
// move that already ended, as the home keeps it, and the Mac mini's real line.

const gib = 1024 ** 3;
const WALL = Date.parse("2026-11-04T05:41:00Z");
const MINI = "mac-mini";
const lines: LoadLine[] = [];
afterEach(() => {
  for (const line of lines.splice(0)) line.dispose();
});

function home(takes: boolean) {
  const tasks = new TaskService({ db: openInMemoryDatabase(), strict: true });
  const taskId = "INF-4410";
  seedTask(tasks, {
    id: taskId,
    title: "Chart the harbour",
    intent: { goal: "Chart the harbour.", userWords: "Chart the harbour for me." },
    status: "idle",
    deviceId: MINI,
  });
  const id = randomUUID();
  tasks.keepLoadRuns([
    {
      taskId,
      run: keptLoadRunOf(
        {
          id,
          taskId,
          how: "left",
          demand: { cpu: 2, memoryBytes: gib },
          readings: 0,
          endedAgoMs: 0,
          waitedMs: 60_000,
          place: {},
        },
        MINI,
        WALL,
      ),
    },
  ]);
  const work = workLoadLine({
    stateFile: join(scratchDir("computer-loads-places-"), "holds.json"),
    now: () => 0,
    wallClock: () => WALL,
    processes: async () => [],
    groupExists: () => true,
  });
  lines.push(work.line);
  const link = { lost: false };
  const ask = vi.fn(async (_computer: string, _channel: string, args: unknown) => {
    const answer = work.answer(args);
    if (link.lost) throw new Error("The answer never arrived");
    return answer;
  });
  const loads = new ComputerLoads({
    local: { snapshot: () => ({ runs: [] }), reconsider: () => {}, taskIds: () => [] },
    work: { ask, inReach: () => true, takesCurrentWork: () => true, onWorkDevice: () => () => {} },
    overrides: () => [],
    moving: () => [],
    wallClock: () => WALL,
    places: {
      due: (computer) => placesDueOn(tasks, computer, WALL + 60_000),
      held: (ids) => placesHeld(tasks, ids),
      takes: () => takes,
    },
  });
  const places = () => tasks.get(taskId)?.shape?.line_places ?? [];
  return { loads, ask, link, places, id, taskId, work };
}

describe("a kept place for a computer that runs work", () => {
  it("is sent in the order to a computer with the change, and leaves the task once its answer names it placed", async () => {
    const f = home(true);
    expect(f.places()).toMatchObject([{ id: f.id, due: MINI }]);
    f.link.lost = true;
    await f.loads.refresh(MINI);
    // Its answer was lost: the place stays on the task, and the next order sends it again.
    expect(f.places()).toHaveLength(1);
    f.link.lost = false;
    await f.loads.refresh(MINI);
    expect(
      f.ask.mock.calls.map(([, , args]) => (args as [{ places?: unknown }])[0].places),
    ).toEqual([
      [{ id: f.id, taskId: f.taskId, demand: { cpu: 2, memoryBytes: gib }, waitedMs: 120_000 }],
      [{ id: f.id, taskId: f.taskId, demand: { cpu: 2, memoryBytes: gib }, waitedMs: 120_000 }],
    ]);
    expect(f.places()).toEqual([]);
    await f.loads.refresh(MINI);
    expect(f.ask.mock.calls[2]?.[2]).toEqual([{ overrides: [], moving: [], places: [] }]);
    f.loads.dispose();
  });

  it("is never sent to a computer without the change, whose order reads as before, and leaves the task", async () => {
    const f = home(false);
    await f.loads.refresh(MINI);
    expect(f.ask.mock.calls[0]?.[2]).toEqual([{ overrides: [], moving: [] }]);
    expect(f.places()).toEqual([]);
    f.loads.dispose();
  });

  it("is never named placed by a line answering a home without the change", () => {
    const f = home(true);
    expect(f.work.answer([{ overrides: [] }])).not.toHaveProperty("placed");
    f.loads.dispose();
  });
});
