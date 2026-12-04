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
  return { calls, ...auto };
}

describe("the host's auto-merge under a kept merge approval", () => {
  it("is asked for the approved pull request at the version approved, when the approval is kept", () => {
    const { calls, approvals } = world();
    expect(calls).toEqual([]);
    expect(approvals.authorizeMerge(TASK, OFFER, false)).toBe("standing");
    expect(calls).toEqual([`enable ${TASK} #${PR} fm/task-meter at ${HEAD}`]);
  });

  it("is taken back when the approval ends, and an end with no approval takes back nothing", () => {
    const { calls, approvals } = world();
    expect(approvals.endAuthorization(TASK, "invalidated", "the work changed")).toBe(false);
    expect(calls).toEqual([]);
    approvals.authorizeMerge(TASK, OFFER, false);
    calls.length = 0;
    expect(approvals.endAuthorization(TASK, "invalidated", "the work changed")).toBe(true);
    expect(calls).toEqual([`cancel ${TASK} #${PR}`]);
  });

  it("is taken back while the captain's guidance holds the merge", () => {
    const { calls, approvals } = world();
    approvals.authorizeMerge(TASK, OFFER, false);
    calls.length = 0;
    expect(approvals.holdForGuidance(TASK)).toBe(1);
    expect(calls).toEqual([`cancel ${TASK} #${PR}`]);
  });

  it("is not asked when the merge is spent: a consumed approval takes nothing back", () => {
    const { calls, approvals } = world();
    approvals.authorizeMerge(TASK, OFFER, false);
    calls.length = 0;
    approvals.consumeStanding(TASK, { head: HEAD });
    expect(calls).toEqual([]);
  });
});
