import type { MergeEffect } from "@shared/cardEffects";
import type { MergeCardRequest } from "@shared/changePresentation";
import type { SettleServiceHost } from "./settleHost";

/** The merge effect a show_merge_card call puts on its card. */
export function mergeEffectFor(request: MergeCardRequest): MergeEffect {
  return {
    kind: "merge",
    after: request.after ?? "close",
    ...(request.asksFirst?.trim() ? { asksFirst: request.asksFirst } : {}),
  };
}

/**
 * Ask the host's own auto-merge to take a merge the app is allowed to make from
 * a card, now that its pull request is open and before its checks finish, so the
 * merge waits on no tick and no turn. A card that asks first, a hold or autonomy
 * off asks nothing yet; the captain's click does (`KeptApproval.authorizeMerge`).
 * Only an approval taken from this card takes the request back when it ends.
 */
export function askAutoMergeAtOpen(
  autoMerge: SettleServiceHost["autoMerge"],
  taskId: string,
  pull: { number: number; branch: string },
  head: string,
): void {
  void autoMerge
    ?.enable(taskId, { prNumber: pull.number, branch: pull.branch, head })
    .catch((caught: unknown) => {
      console.warn("[crew] auto-merge could not be asked:", caught);
    });
}
