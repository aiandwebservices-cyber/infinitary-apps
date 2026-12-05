/**
 * A `blocks` wait names a shared planned file (docs/task-graph.md): in a
 * project the setting names, the first mate's wait with no shared file is
 * refused and both tasks stay free; one with a shared file is kept with that
 * file on the link; the one-time drop ends older waits that share none.
 */

import { describe, expect, it } from "vitest";
import { fakeCrewmate, intentOf, setup } from "../../../tests/helpers/crewHarness";
import { freshDatabase } from "../../../tests/helpers/database";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { dropUnsharedWaits } from "./unsharedWaits";

function project(on = true) {
  const h = setup(fakeCrewmate(), { blocksNeedSharedFile: () => on });
  // The rule reads the project through the injected setting, so any registered one serves.
  const repo = h.repos.ensurePersonal(h.paths.defaultWorkspaceDir);
  const plan = (title: string, planned?: string[], blockedBy?: string[]) =>
    h.supervisor.intake.plan({
      startPolicy: "on-request",
      title,
      intent: intentOf(title),
      repoId: repo.id,
      ...(planned ? { shape: { planned_files: planned } } : {}),
      ...(blockedBy ? { blockedBy } : {}),
    });
  return { ...h, plan };
}

describe("a blocks wait names a shared planned file", () => {
  it("refuses a link with no shared planned file, and both tasks stay free", () => {
    const { supervisor, tasks, plan } = project();
    const a = plan("A", ["src/a.ts"]);
    const b = plan("B", ["src/b.ts"]);
    expect(supervisor.intake.linkTasks(a.key, b.key, "blocks")).toMatch(
      /names no shared planned file.*both start at once/,
    );
    expect(tasks.graph.blockers(b.id)).toEqual([]);
    // No plan on either side shares nothing too.
    const c = plan("C");
    expect(supervisor.intake.linkTasks(a.key, c.key, "blocks")).toMatch(/^Refused: /);
    // create_task files nothing rather than record the wait.
    expect(() => plan("D", ["src/d.ts"], [a.id])).toThrow(/Nothing was filed\. Refused: /);
  });

  it("keeps a link whose tasks share a planned file, with the file recorded", () => {
    const { supervisor, tasks, plan } = project();
    const a = plan("A", ["src/"]);
    const b = plan("B", ["src/shared.ts", "docs/b.md"]);
    expect(supervisor.intake.linkTasks(a.key, b.key, "blocks")).toMatch(/^Recorded: /);
    expect(tasks.graph.linksTo(b.id)).toMatchObject([
      { fromId: a.id, type: "blocks", sharedFile: "src/shared.ts" },
    ]);
    expect(tasks.timeline(b.id).find((e) => e.kind === "linked")?.text).toBe(
      `waits for "A" (${a.key}) on src/shared.ts`,
    );
    const c = plan("C", ["src/shared.ts"], [b.id]);
    expect(tasks.graph.linksTo(c.id)).toMatchObject([
      { fromId: b.id, sharedFile: "src/shared.ts" },
    ]);
  });

  it("records any wait when the setting leaves the project out", () => {
    const { supervisor, tasks, plan } = project(false);
    const a = plan("A", ["src/a.ts"]);
    const b = plan("B", ["src/b.ts"]);
    expect(supervisor.intake.linkTasks(a.key, b.key, "blocks")).toMatch(/^Recorded: /);
    expect(tasks.graph.blockers(b.id).map((t) => t.id)).toEqual([a.id]);
  });
});

describe("dropUnsharedWaits", () => {
  it("ends open waits that share no planned file, logged on the waiter, and keeps the rest", () => {
    const tasks = new TaskService({ db: freshDatabase(), strict: true });
    const work = (id: string, planned: string[], blockedBy?: string[], repoId = "r") =>
      seedTask(tasks, {
        id,
        title: id,
        status: "queued",
        repoId,
        shape: { kind: "unclear", planned_files: planned },
        ...(blockedBy ? { blockedBy } : {}),
      });
    work("blocker", ["src/a.ts"]);
    work("unshared", ["src/b.ts"], ["blocker"]);
    work("shared", ["src/a.ts"], ["blocker"]);
    work("elsewhere", ["src/b.ts"], ["blocker"], "other");
    expect(dropUnsharedWaits(tasks, (repoId) => repoId === "r")).toBe(1);
    expect(tasks.graph.liveBlocks("unshared")).toEqual([]);
    expect(tasks.timeline("unshared").find((e) => e.kind === "unlinked")?.text).toContain(
      "name no shared planned file",
    );
    expect(tasks.graph.liveBlocks("shared")).toHaveLength(1);
    expect(tasks.graph.liveBlocks("elsewhere")).toHaveLength(1);
  });
});
