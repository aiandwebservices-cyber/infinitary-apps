import { describe, expect, it, vi } from "vitest";
import { startWhenRoomFrees } from "./startOnRoom";

// A reading is the signal that room freed: it runs the ready sweep at once when work waits, one sweep at a time.
describe("starting ready work when a reading lands", () => {
  function wired(waiting: () => boolean, sweep: () => Promise<void>) {
    let reading = () => {};
    const stop = startWhenRoomFrees({
      onRead: (listener) => {
        reading = listener;
        return () => {};
      },
      waiting,
      sweep,
    });
    return { reading: () => reading(), stop };
  }

  it("sweeps on a reading while ready work waits, and not when none does", async () => {
    const sweep = vi.fn(async () => {});
    let waiting = false;
    const { reading } = wired(() => waiting, sweep);
    reading();
    expect(sweep).not.toHaveBeenCalled();
    waiting = true;
    reading();
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("never runs two sweeps at once, and sweeps again once the first ends", async () => {
    let end = () => {};
    const sweep = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          end = resolve;
        }),
    );
    const { reading } = wired(() => true, sweep);
    reading();
    reading();
    expect(sweep).toHaveBeenCalledTimes(1);
    end();
    await Promise.resolve();
    await Promise.resolve();
    reading();
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it("keeps listening after a sweep fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sweep = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const { reading } = wired(() => true, sweep);
    reading();
    await new Promise((resolve) => setTimeout(resolve, 0));
    reading();
    expect(sweep).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
