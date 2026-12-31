import { LOAD_ORDER, type LoadEndedRun, type LoadSnapshot, loadOrders } from "@shared/load";
import { LoadLine } from "./loadLine";

/**
 * The line of a computer that runs work, which keeps the overrides, moving
 * tasks, task priorities and owed rebuilds its home sent in the last `inf:computer:load` order and answers that
 * order with its line facts (src/core/helper/run.ts).
 */
export function workLoadLine(
  options: Omit<
    ConstructorParameters<typeof LoadLine>[0],
    "overridden" | "moving" | "priority" | "rebuildOwed" | "scheduler"
  >,
): {
  line: LoadLine;
  answer: (args: unknown) => LoadSnapshot & { ended?: LoadEndedRun[]; placed?: string[] };
} {
  let overrides = new Set<string>();
  let moving = new Set<string>();
  let priorities = new Map<string, number>();
  let rebuilds = new Set<string>();
  // On until the home's order says otherwise: an older home, which sends no
  // switch, keeps the line every computer had before the switch.
  let scheduler = true;
  const line = new LoadLine({
    ...options,
    scheduler: () => scheduler,
    overridden: (taskId) => overrides.has(taskId),
    moving: () => moving,
    priority: (taskId) => priorities.get(taskId),
    rebuildOwed: (taskId) => rebuilds.has(taskId),
  });
  return {
    line,
    answer: (args) => {
      const [request] = loadOrders[LOAD_ORDER].request.parse(args);
      overrides = new Set(request.overrides);
      // A home without the moving list sends none: nothing moves off here for it.
      moving = new Set(request.moving);
      // A home without priorities sends none: every task here reads as normal.
      priorities = new Map(Object.entries(request.priorities ?? {}));
      // A home without owed rebuilds sends none: every task ranks by its priority.
      rebuilds = new Set(request.rebuilds);
      scheduler = request.scheduler !== false;
      line.levelsArrived();
      // A home that keeps ended runs always sends endedKept, even empty; an older
      // home sends none and gets none, so they wait for a home that keeps them
      // instead of riding every two-second answer to it.
      if (request.endedKept) line.endedKept(request.endedKept);
      // After the moving list: a place comes only once its task's move ended.
      const placed = request.places ? line.takePlaces(request.places) : undefined;
      line.reconsider();
      return {
        ...line.reading(),
        ...(line.holdsRun() ? { holds: true as const } : {}),
        ...(request.endedKept ? { ended: line.endedRuns() } : {}),
        ...(placed ? { placed } : {}),
      };
    },
  };
}
