import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import {
  markStackedStarts,
  recordStackedStart,
  stackedRefusal,
  stackedSteer,
} from "./stackedStarts";

const HEAD = "a".repeat(40);
const NEWER = "b".repeat(40);

/** A started blocker `blocker` that passed review at HEAD and pushed it, and an unstarted waiter. */
function setup(opts: { enabled?: boolean; delivery?: object; waiter?: object } = {}) {
  const tasks = new TaskService({ db: freshDatabase(), strict: true });
  seedTask(tasks, {
    id: "blocker",
    title: "Blocker",
    status: "running",
    repoId: "r",
    repoDir: "/r",
    worktreeDir: "/w",
    branch: "inf/blocker",
  });
  seedDelivery(tasks, "blocker", {
    mode: "direct-pr",
    prNumber: 7,
    headSha: HEAD,
    reviewVerdict: "pass",
    reviewSha: HEAD,
    ...opts.delivery,
  });
  seedTask(tasks, {
    id: "waiter",
    title: "Waiter",
    status: "queued",
    repoId: "r",
    blockedBy: ["blocker"],
    ...opts.waiter,
  });
  const mark = () =>
    markStackedStarts({ tasks, enabled: () => opts.enabled ?? true, here: () => true });
  const ready = () => tasks.graph.listReady().map((record) => record.id);
  return { tasks, mark, ready };
}

describe("markStackedStarts", () => {
  it("starts a waiter on its blocker's reviewed, pushed version", () => {
    const { tasks, mark, ready } = setup();
    expect(ready()).not.toContain("waiter");
    mark();
    expect(tasks.get("waiter")?.shape?.stacked_on).toEqual({
      task: tasks.get("blocker")?.key,
      branch: "inf/blocker",
      head: HEAD,
    });
    expect(ready()).toContain("waiter");
  });

  it("holds the waiter while the review has not passed or the version is not pushed", () => {
    for (const delivery of [
      { reviewVerdict: "findings" },
      { reviewVerdict: undefined, reviewSha: undefined },
      { prNumber: undefined },
      { unpushed: { pushed: HEAD, head: NEWER, commits: [NEWER] } },
      { reviewSha: NEWER },
    ]) {
      const { tasks, mark, ready } = setup({ delivery });
      mark();
      expect(tasks.get("waiter")?.shape?.stacked_on).toBeUndefined();
      expect(ready()).not.toContain("waiter");
    }
  });

  it("holds the waiter when the setting is off, it has a second wait, or it needs the merge", () => {
    const off = setup({ enabled: false });
    off.mark();
    expect(off.ready()).not.toContain("waiter");

    const second = setup();
    seedTask(second.tasks, { id: "other", title: "Other", status: "queued", repoId: "r" });
    second.tasks.graph.link("other", "waiter", "blocks", "host");
    second.mark();
    expect(second.ready()).not.toContain("waiter");

    const merged = setup({ waiter: { shape: { kind: "unclear", needs_merge: ["blocker"] } } });
    merged.mark();
    expect(merged.ready()).not.toContain("waiter");
  });

  it("holds the waiter that would start on another computer", () => {
    const { tasks, ready } = setup();
    markStackedStarts({ tasks, enabled: () => true, here: () => false });
    expect(ready()).not.toContain("waiter");
  });

  it("keeps the blocks edge, so the waiter's merge still follows its blocker", () => {
    const { tasks, mark } = setup();
    mark();
    expect(tasks.graph.liveBlocks("waiter").map(({ task }) => task.id)).toEqual(["blocker"]);
  });

  it("stops listing the waiter once its blocker is dropped", () => {
    const { tasks, mark, ready } = setup();
    mark();
    tasks.close("blocker", { status: "dropped", reason: "cancelled", actor: "host" });
    expect(ready()).not.toContain("waiter");
  });
});

describe("recordStackedStart", () => {
  it("writes a task event that names the base", () => {
    const { tasks, mark } = setup();
    mark();
    const waiter = tasks.get("waiter");
    if (!waiter) throw new Error("no waiter");
    recordStackedStart(tasks, waiter);
    const key = tasks.get("blocker")?.key;
    const event = tasks.timeline("waiter").find((e) => e.text.includes("stacked"));
    expect(event?.text).toContain(`${key}`);
    expect(event?.text).toContain(HEAD.slice(0, 7));
    expect(event?.text).toContain("inf/blocker");
  });
});

describe("stackedSteer", () => {
  function started() {
    const f = setup();
    f.mark();
    return f;
  }
  const steer = (tasks: TaskService) => {
    const waiter = tasks.get("waiter");
    return waiter ? stackedSteer(tasks, waiter) : undefined;
  };

  it("says nothing while the blocker stands as it was reviewed", () => {
    expect(steer(started().tasks)).toBeUndefined();
  });

  it("tells a rebase onto main once the blocker merged", () => {
    const { tasks } = started();
    tasks.close("blocker", { status: "done", reason: "merged", actor: "host" });
    expect(steer(tasks)?.facts).toMatchObject({ kind: "stacked-base", state: "merged" });
  });

  it("tells a rebase or a restart when the blocker is dropped", () => {
    const { tasks } = started();
    tasks.close("blocker", { status: "dropped", reason: "cancelled", actor: "host" });
    expect(steer(tasks)?.facts).toMatchObject({ kind: "stacked-base", state: "dropped" });
  });

  it("tells a rebase or a restart when the blocker's branch changed after review", () => {
    const { tasks } = started();
    seedDelivery(tasks, "blocker", { headSha: NEWER });
    const wake = steer(tasks);
    expect(wake?.facts).toMatchObject({ kind: "stacked-base", state: "changed", now: NEWER });
    // One steer for each new version.
    expect(wake?.once).toContain(NEWER);
  });

  it("is for stacked tasks only", () => {
    const { tasks } = setup();
    expect(steer(tasks)).toBeUndefined();
  });
});

describe("stackedRefusal", () => {
  function merged() {
    const f = setup();
    f.mark();
    f.tasks.close("blocker", { status: "done", reason: "merged", actor: "host" });
    return f.tasks;
  }
  const refusal = (tasks: TaskService, holds: boolean | null) => {
    const waiter = tasks.get("waiter");
    if (!waiter) throw new Error("no waiter");
    return stackedRefusal(tasks, { ...waiter, worktreeDir: "/w" }, async () => holds);
  };

  it("refuses to open or update the change while the branch still holds the merged blocker's version", async () => {
    expect(await refusal(merged(), true)).toMatch(/rebase/i);
  });

  it("lets the change through once the branch no longer holds it, and ends the stack", async () => {
    const tasks = merged();
    expect(await refusal(tasks, false)).toBeUndefined();
    expect(tasks.get("waiter")?.shape?.stacked_on).toBeUndefined();
  });

  it("refuses nothing while the blocker is unmerged, or when git cannot say", async () => {
    const live = setup();
    live.mark();
    expect(await refusal(live.tasks, true)).toBeUndefined();
    expect(await refusal(merged(), null)).toBeUndefined();
  });
});
