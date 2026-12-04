import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeForge, insertDirectPrTask, setup } from "../../../tests/helpers/prCiHarness";
import type { ForgeChange } from "../forge";
import { ChangeAutoMerge } from "./changeAutoMerge";

// SCR-446, auto-merge at open: a request GitHub holds is taken back when the app reads the
// pull request at another version, so every read of a task's change must tell it the version.
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

afterEach(() => vi.restoreAllMocks());

describe("a check reading and the host's auto-merge request", () => {
  it("tells it the version of the pull request each reading found, for the watch and for check_change", async () => {
    const observe = vi.spyOn(ChangeAutoMerge.prototype, "observe");
    const forge = new FakeForge();
    forge.states = ["pending"];
    const { tasks, repos, service } = setup({ forge });
    await insertDirectPrTask(tasks, repos);

    await service.checks.readWatched("ab12cd34");
    expect(observe).toHaveBeenLastCalledWith(
      "ab12cd34",
      expect.objectContaining({ headSha: "feedbeef" }),
    );

    forge.change = { ...(forge.change as ForgeChange), headSha: "feed0002" };
    await service.checkTool.checkForCrew("ab12cd34");
    expect(observe).toHaveBeenLastCalledWith(
      "ab12cd34",
      expect.objectContaining({ headSha: "feed0002" }),
    );
  });
});
