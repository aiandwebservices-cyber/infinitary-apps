import type { Forge, WorkflowJobLine } from "../forge";
import { type CheckFailure, readFailureLog } from "./ciFailure";

/** How long a failed job's log may take to arrive before the wake goes without it. */
export const FAILURE_READ_LIMIT_MS = 20_000;

const FAILED_JOB = new Set(["failure", "timed_out", "startup_failure"]);

/**
 * The failed job that is the red check `check`: the job of that name, where
 * the host names a check as `<workflow> / <job>` too; else the run's only
 * failed job. A run with several failed jobs and no name match gives none,
 * as no job is then the check.
 */
export function jobOfCheck(
  jobs: readonly WorkflowJobLine[],
  check: string,
): WorkflowJobLine | undefined {
  const failed = jobs.filter((job) => job.conclusion !== null && FAILED_JOB.has(job.conclusion));
  const named = failed.find(
    (job) =>
      job.name === check || check.endsWith(` / ${job.name}`) || job.name.endsWith(` / ${check}`),
  );
  return named ?? (failed.length === 1 ? failed[0] : undefined);
}

/**
 * Read a red check's failed job log once and name what failed in it. REST
 * cost: the run's job list and the one job's log, two calls. A host that has
 * no workflow reads, a check with no run, a job that cannot be told apart
 * and a log that does not arrive in time give nothing, and the wake goes on
 * without the failure.
 */
export async function readCheckFailure(
  forge: Forge,
  check: { name: string; run?: number },
): Promise<CheckFailure | undefined> {
  const workflows = forge.workflows;
  if (!workflows || check.run === undefined) return undefined;
  const reading = (async () => {
    const job = jobOfCheck((await workflows.jobs(check.run as number)).jobs, check.name);
    if (!job) return undefined;
    const { text } = await workflows.jobLog(check.run as number, job.id);
    return { check: check.name, ...readFailureLog(text) };
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), FAILURE_READ_LIMIT_MS);
  });
  try {
    return await Promise.race([reading, late]);
  } finally {
    clearTimeout(timer);
    // A read let go at the limit that fails later is no one's to hear.
    reading.catch(() => undefined);
  }
}
