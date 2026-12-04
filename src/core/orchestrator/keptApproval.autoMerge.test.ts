import { describe, expect, it } from "vitest";
import { HEAD, PR, settleWorld, TASK } from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";

/**
 * SCR-446, auto-merge at open: the kept merge approval is where the host's own auto-merge
 * is asked (the captain's click, or the app's under autonomy) and where it is taken back,
 * since GitHub merges at whatever version it finds.
 */

const OFFER = { cardId: "card-meter", offerId: "offer-meter", actionId: "merge" };

function world() {
  const calls: string[] = [];
  const auto = settleWorld({
    autoMerge: {
      enable: async (task, target) => {
        calls.push(`enable ${task} #${target.prNumber} ${target.branch} at ${target.head}`);
      },
      cancel: async (task, target) => {
        calls.push(`cancel ${task} #${target.prNumber}`);
      },
      cancelAll: async (task) => {
        calls.push(`cancel all ${task}`);
      },
      guard: () => {},
    },
  });
  // The offer the host published after its checks passed at a known head.
  const origin = "https://github.com/o/meter.git";
  seedDelivery(auto.tasks, TASK, {
    publicationOrigin: origin,
    completionOffers: [
      {
        ...OFFER,
        headSha: HEAD,
        prNumber: PR,
        at: 1,
        destination: { repoId: "project", origin, branch: "fm/task-meter" },
      },
    ],
  });
  return { calls, origin, ...auto };
}

describe("the host's auto-merge under a kept merge approval", () => {
  it("is asked for the approved pull request at the version approved, when the approval is kept", () => {
    const { calls, approvals } = world();
    expect(calls).toEqual([]);
    expect(approvals.authorizeMerge(TASK, OFFER, false)).toBe("standing");
    expect(calls).toEqual([`enable ${TASK} #${PR} fm/task-meter at ${HEAD}`]);
  });

  it("is asked for an approval that joins the one standing, for its own pull request and version", () => {
    const { calls, approvals, tasks, origin } = world();
    approvals.authorizeMerge(TASK, OFFER, false);
    calls.length = 0;
    const second = { cardId: "card-meter-2", offerId: "offer-meter-2", actionId: "merge" };
    const head = "b".repeat(40);
    // A second pull request the task opened, approved through its own review.
    const review = {
      id: "review-meter-2",
      kind: "github" as const,
      host: "github.com",
      owner: "o",
      name: "meter",
      number: PR + 1,
      headSha: head,
      base: "main",
      branch: "fm/task-meter-2",
      method: "squash" as const,
      title: "fix(meter): the second reading",
      at: 2,
    };
    seedDelivery(tasks, TASK, {
      completionOffers: [
        {
          ...OFFER,
          headSha: HEAD,
          prNumber: PR,
          at: 1,
          destination: { repoId: "project", origin, branch: "fm/task-meter" },
        },
        {
          ...second,
          headSha: head,
          prNumber: PR + 1,
          at: 2,
          destination: { repoId: "project", origin, branch: "fm/task-meter-2" },
        },
      ],
      mergeReviews: [review],
    });
    expect(approvals.authorizeMerge(TASK, second, false, review.id)).toBe("queued");
    expect(calls).toEqual([`enable ${TASK} #${PR + 1} fm/task-meter-2 at ${head}`]);
  });

  it("is taken back when the approval ends, and an end with no approval still takes back the task's requests", () => {
    const { calls, approvals } = world();
    expect(approvals.endAuthorization(TASK, "invalidated", "the work changed")).toBe(false);
    expect(calls).toEqual([`cancel all ${TASK}`]);
    approvals.authorizeMerge(TASK, OFFER, false);
    calls.length = 0;
    expect(approvals.endAuthorization(TASK, "invalidated", "the work changed")).toBe(true);
    expect(calls).toEqual([`cancel ${TASK} #${PR}`]);
  });

  it("is taken back while the captain's guidance holds the merge, with or without an approval", () => {
    const { calls, approvals } = world();
    expect(approvals.holdForGuidance(TASK)).toBeUndefined();
    expect(calls).toEqual([`cancel all ${TASK}`]);
    approvals.authorizeMerge(TASK, OFFER, false);
    calls.length = 0;
    expect(approvals.holdForGuidance(TASK)).toBe(1);
    expect(calls).toEqual([`cancel all ${TASK}`, `cancel ${TASK} #${PR}`]);
  });

  it("is taken back when the captain's guidance never reached the task, with no approval standing", () => {
    const { calls, approvals } = world();
    expect(approvals.strandGuidance(TASK, [{ row: 1, mark: 1 }])).toBeUndefined();
    expect(calls).toEqual([`cancel all ${TASK}`]);
    calls.length = 0;
    expect(approvals.strandGuidance(TASK, [])).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("is taken back when an interruption revokes the merge with no approval standing", () => {
    const { calls, approvals } = world();
    expect(approvals.revokeMergeAuthorization(TASK, "the captain interrupted it")).toBe(false);
    expect(calls).toEqual([`cancel all ${TASK}`]);
  });

  it("is not asked when the merge is spent: a consumed approval takes nothing back", () => {
    const { calls, approvals } = world();
    approvals.authorizeMerge(TASK, OFFER, false);
    calls.length = 0;
    approvals.consumeStanding(TASK, { head: HEAD });
    expect(calls).toEqual([]);
  });

  it.each([
    ["dropped", "cancelled", [`cancel all ${TASK}`]],
    ["done", "merged", []],
  ] as const)(
    "is taken back when the task closes %s, unless the host merged it",
    async (status, reason, expected) => {
      const { calls, closing } = world();
      await closing.closeTask(TASK, { status, reason, actor: "firstmate" });
      expect(calls).toEqual(expected);
    },
  );
});
