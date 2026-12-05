/**
 * Intent: the owner's approval of 2026-12-04 (docs/heavy-runs.md, "A project with one local
 * check"). An AeroCRM crewmate runs only `node scripts/local-check.mjs` locally: it is told
 * that command alone, its shell gets no load command, and it never joins this computer's
 * line. The setting turns it off; another project keeps the line. Driven through a real
 * CrewSupervisor (tests/helpers/crewHarness.ts).
 */
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { CREWMATE_LOAD_LINE, crewmateLocalCheckLine } from "../pi/piResources";
import { LOCAL_CHECK_ONLY_OFF_FLAG, localCheckOnly } from "./localCheckOnly";

fakeCrewTimersEachTest();

const CHECK = "node scripts/local-check.mjs";

async function started(project: string, flags: Record<string, boolean> = {}) {
  const grants: { load?: unknown }[] = [];
  const forTask = vi.fn(() => ({}) as never);
  const h = setup(fakeCrewmate(), {
    load: { forTask, available: () => true },
    localCheck: localCheckOnly({ getFlag: (key) => flags[key] === true }),
    taskCommands: {
      grant: (_taskId, tools) => {
        grants.push(tools);
        return { env: {}, path: ["/app/axi-bin"] };
      },
    },
  });
  h.db
    .prepare(
      "INSERT INTO repos (id, path, name, added_at, setup_kind, origin, delivery, autonomy, kind) VALUES ('r1', ?, ?, 1, 'clone', NULL, 'direct-pr', 1, 'project')",
    )
    .run(`/fleet/${project}`, project);
  await h.supervisor.intake.commission({
    title: "Fix the lead export",
    intent: intentOf("fix the lead export"),
    repoId: "r1",
  });
  await tick();
  const spec = h.specs[0];
  const prompt = h.sessionSpecs[0]?.instructions.base ?? "";
  return { spec, prompt, grants, forTask, session: h.sessionSpecs[0] };
}

describe("a project whose only local check is one command", () => {
  it("serves an AeroCRM crewmate that command alone and never puts it in the line", async () => {
    const { spec, prompt, grants, forTask, session } = await started("aerocrm");
    expect(spec?.localCheck).toBe(CHECK);
    expect(prompt).toContain(crewmateLocalCheckLine(CHECK));
    expect(prompt).not.toContain(CREWMATE_LOAD_LINE);
    expect(spec?.load).toBeUndefined();
    expect(session?.load).toBeUndefined();
    expect(grants.every((tools) => tools.load === undefined)).toBe(true);
    expect(forTask).not.toHaveBeenCalled();
  });

  it("keeps the line when the setting turns it off", async () => {
    const { spec, prompt, grants, forTask } = await started("aerocrm", {
      [LOCAL_CHECK_ONLY_OFF_FLAG]: true,
    });
    expect(spec?.localCheck).toBeUndefined();
    expect(prompt).toContain(CREWMATE_LOAD_LINE);
    expect(prompt).not.toContain(CHECK);
    expect(grants.some((tools) => tools.load !== undefined)).toBe(true);
    expect(forTask).toHaveBeenCalled();
  });

  it("keeps the line for another project", async () => {
    const { spec, prompt } = await started("nimbus");
    expect(spec?.localCheck).toBeUndefined();
    expect(prompt).toContain(CREWMATE_LOAD_LINE);
  });
});
