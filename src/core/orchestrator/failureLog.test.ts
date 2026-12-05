import { describe, expect, it, vi } from "vitest";
import type { Forge, WorkflowJobLine } from "../forge";
import { FAILURE_READ_LIMIT_MS, jobOfCheck, readCheckFailure } from "./failureLog";

/**
 * SCR-461: a red check is read through its failed job. GitHub names a check
 * by its job, or `<workflow> / <job>` where a run holds several workflows;
 * the job list below is the shape its jobs API gives.
 */
const job = (id: number, name: string, conclusion: string | null): WorkflowJobLine => ({
  id,
  name,
  status: "completed",
  conclusion,
  failedAt: null,
});

describe("jobOfCheck", () => {
  const jobs = [
    job(1, "hermetic-jest", "failure"),
    job(2, "money-pg", "failure"),
    job(3, "lint", "success"),
  ];

  it("takes the failed job of the check's own name", () => {
    expect(jobOfCheck(jobs, "money-pg")?.id).toBe(2);
  });

  it("takes the failed job when the host names the check with its workflow", () => {
    expect(jobOfCheck(jobs, "CI / hermetic-jest")?.id).toBe(1);
  });

  it("takes the run's only failed job for a check it cannot match by name", () => {
    expect(
      jobOfCheck([job(1, "build (ubuntu)", "failure"), job(2, "lint", "success")], "build")?.id,
    ).toBe(1);
  });

  it("gives no job when several failed and none is the check", () => {
    expect(jobOfCheck(jobs, "e2e")).toBeUndefined();
  });

  it("never takes a job that passed or is still running", () => {
    expect(jobOfCheck([job(3, "lint", "success"), job(4, "e2e", null)], "lint")).toBeUndefined();
  });
});

describe("readCheckFailure", () => {
  const forgeWith = (jobLog: () => Promise<{ text: string }>) =>
    ({
      workflows: {
        jobs: async () => ({
          jobs: [job(10, "hermetic-jest", "failure")],
          total: 1,
          complete: true,
        }),
        jobLog,
      },
    }) as unknown as Forge;

  it("gives nothing when the host has no workflow reads or the check has no run", async () => {
    expect(await readCheckFailure({} as Forge, { name: "hermetic-jest", run: 1 })).toBeUndefined();
    expect(
      await readCheckFailure(
        forgeWith(async () => ({ text: "" })),
        { name: "hermetic-jest" },
      ),
    ).toBeUndefined();
  });

  it("goes without the failure when the log does not arrive within the limit", async () => {
    vi.useFakeTimers();
    try {
      const reading = readCheckFailure(
        forgeWith(() => new Promise(() => {})),
        {
          name: "hermetic-jest",
          run: 5,
        },
      );
      await vi.advanceTimersByTimeAsync(FAILURE_READ_LIMIT_MS);
      expect(await reading).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a read the host refused, for the caller to say", async () => {
    await expect(
      readCheckFailure(
        forgeWith(async () => {
          throw new Error("logs expired");
        }),
        { name: "hermetic-jest", run: 5 },
      ),
    ).rejects.toThrow("logs expired");
  });
});
