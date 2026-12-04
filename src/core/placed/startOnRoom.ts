/**
 * Room frees when a computer's fresh reading lands (`ComputerResourceFeed.onRead`):
 * the ready sweep runs then, so the next ready task starts at once, in the
 * sweep's order, not at the next tick. A sweep still running is not doubled;
 * the next reading finds anything it missed. Returns the stop.
 */
export function startWhenRoomFrees(options: {
  onRead: (listener: () => void) => () => void;
  /** Ready work is waiting for a start. */
  waiting: () => boolean;
  sweep: () => Promise<void>;
}): () => void {
  let sweeping = false;
  return options.onRead(() => {
    if (sweeping || !options.waiting()) return;
    sweeping = true;
    options
      .sweep()
      .catch((caught: unknown) =>
        console.warn("[crew] the start sweep after a reading failed:", caught),
      )
      .finally(() => {
        sweeping = false;
      });
  });
}
