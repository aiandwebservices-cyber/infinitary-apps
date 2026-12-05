/**
 * No live session during a wait (docs/report-sort.md, "No live session during
 * a wait"): while the host watches a task's checks or a decision card of the
 * task waits on the captain, its crewmate exits as soon as its turn ends, and
 * the host wakes it once with the result.
 *
 * The flag `wait-sleep-off` in the home's settings turns it off
 * (`SettingsStore.getFlag`).
 */
export const WAIT_SLEEP_OFF_FLAG = "wait-sleep-off";

// shortcut: on by default for the projects named here only; a per-project setting replaces this list once a second project wants it.
const WAIT_SLEEP_PROJECTS: ReadonlySet<string> = new Set(["aerocrm"]);

/** Whether a task in the named project sleeps through its waits. */
export function waitSleeps(projectName: string | undefined, off: boolean): boolean {
  return !off && projectName !== undefined && WAIT_SLEEP_PROJECTS.has(projectName.toLowerCase());
}
