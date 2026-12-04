import { describe, expect, it, vi } from "vitest";
import type { Forge, ForgeChange } from "../forge";
import { ChangeAutoMerge } from "./changeAutoMerge";
import type { ChangeContext } from "./changeContext";
import type { ChangeMerge } from "./changeMerge";

/**
 * SCR-446, auto-merge at open: what the host's own auto-merge request carries (the saved
 * story's words, the checked version), when it is left to the app's own merge, and that a
 * request taken back never overtakes the one asked after it.
 */

const CHANGE: ForgeChange = {
  number: 7,
  url: "https://github.com/octo/meter/pull/7",
  branch: "inf/fix-meter",
  headSha: "feedbeef",
  title: "fix(meter): correct the reading",
  body: "Why",
};
const TARGET = { prNumber: 7, branch: "inf/fix-meter", head: "feedbeef" };

function world(
  over: Partial<Forge> = {},
  story: ForgeChange = { ...CHANGE, squashMessage: "Story words" },
) {
  const notes: string[] = [];
  const sent: string[] = [];
  const forge = {
    place: "GitHub",
    label: (change: { number?: number }) => `#${change.number}`,
    changeFor: vi.fn(async () => CHANGE),
    mergeWays: vi.fn(async () => ({ squash: true, rebase: false, merge: false })),
    autoMerge: vi.fn(async (change: ForgeChange, head: string) => {
      sent.push(`enable ${head} ${change.squashMessage}`);
      return "enabled" as const;
    }),
    cancelAutoMerge: vi.fn(async (number: number) => {
      sent.push(`cancel ${number}`);
      return true;
    }),
    ...over,
  } as unknown as Forge;
  const assertPublished = vi.fn(async () => story);
  const autoMerge = new ChangeAutoMerge(
    {
      options: {
        tasks: { note: (_task: string, text: string) => void notes.push(text) },
        presentations: { assertPublished },
      },
    } as unknown as ChangeContext,
    { pullForge: () => forge } as unknown as ChangeMerge,
  );
  return { autoMerge, forge, notes, sent, assertPublished };
}

describe("ChangeAutoMerge", () => {
  it("asks the host with the saved story's words at the version read, and says so on the task", async () => {
    const { autoMerge, sent, notes } = world();
    await autoMerge.enable("task", TARGET);
    expect(sent).toEqual(["enable feedbeef Story words"]);
    expect(notes).toEqual([
      "Asked GitHub to merge #7 by itself once its checks pass (auto-merge, squash) at feedbeef.",
    ]);
  });

  it("leaves a version the branch moved past to the app's own merge, asking nothing", async () => {
    const { autoMerge, sent, notes } = world();
    await autoMerge.enable("task", { ...TARGET, head: "older" });
    expect(sent).toEqual([]);
    expect(notes).toEqual([expect.stringContaining("moved past the version approved")]);
  });

  it("asks nothing of a project that allows no squash", async () => {
    const { autoMerge, sent } = world({
      mergeWays: vi.fn(async () => ({ squash: false, rebase: true, merge: false })),
    });
    await autoMerge.enable("task", TARGET);
    expect(sent).toEqual([]);
  });

  it("asks nothing when the story is not published at this version, and notes the host's own words on a refusal", async () => {
    const unpublished = world();
    unpublished.assertPublished.mockRejectedValueOnce(
      new Error("The current story has not been published."),
    );
    await unpublished.autoMerge.enable("task", TARGET);
    expect(unpublished.sent).toEqual([]);
    expect(unpublished.notes[0]).toContain("The current story has not been published.");
    expect(unpublished.notes[0]).toContain("The app merges it itself once its checks pass.");

    const refused = world({
      autoMerge: vi.fn(async () => {
        throw new Error("GitHub does not allow auto-merge on this project");
      }),
    } as never);
    await expect(refused.autoMerge.enable("task", TARGET)).resolves.toBeUndefined();
    expect(refused.notes[0]).toContain("does not allow auto-merge");
  });

  it("stays silent when the host already holds the request or the change is already mergeable", async () => {
    for (const answer of ["already", "clean"] as const) {
      const { autoMerge, notes } = world({ autoMerge: vi.fn(async () => answer) } as never);
      await autoMerge.enable("task", TARGET);
      expect(notes).toEqual([]);
    }
  });

  it("runs a take-back and the request asked after it in the order made", async () => {
    const { autoMerge, sent, forge } = world();
    let release: () => void = () => {};
    (forge.changeFor as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<ForgeChange>((resolve) => (release = () => resolve(CHANGE))),
    );
    const first = autoMerge.enable("task", TARGET);
    const taken = autoMerge.cancel("task", TARGET);
    const again = autoMerge.enable("task", TARGET);
    await Promise.resolve();
    expect(sent).toEqual([]);
    release();
    await Promise.all([first, taken, again]);
    expect(sent).toEqual([
      "enable feedbeef Story words",
      "cancel 7",
      "enable feedbeef Story words",
    ]);
  });

  it("notes a take-back, and never throws on a host that fails it", async () => {
    const { autoMerge, notes } = world();
    await autoMerge.cancel("task", TARGET);
    expect(notes).toEqual([
      "Took back the auto-merge request on #7: GitHub no longer merges it by itself.",
    ]);
    const failing = world({
      cancelAutoMerge: vi.fn(async () => {
        throw new Error("boom");
      }),
    } as never);
    await expect(failing.autoMerge.cancel("task", TARGET)).resolves.toBeUndefined();
    expect(failing.notes[0]).toContain("Could not take back");
  });
});
