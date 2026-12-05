/**
 * A project whose only local check is one command (docs/heavy-runs.md, "A project with one
 * local check"): its crewmate gets no declared-run line and is told that command alone, and
 * the pull request's checks stay the merge gate. On by default for the projects named here;
 * the setting `settings.getFlag(LOCAL_CHECK_ONLY_OFF_FLAG)` turns it off without a new build.
 */
export const LOCAL_CHECK_ONLY_OFF_FLAG = "local-check-only-off";

/** Project name, as the projects list keeps it, to its one local check. */
const LOCAL_CHECK_ONLY: Readonly<Record<string, string>> = {
  // The owner's approval of 2026-12-04: its line of local tsc and jest held tasks 30 hours a night.
  // i18n-exempt: a command served to a crewmate model, not shown to a person
  aerocrm: "node scripts/local-check.mjs",
};

/** The one local check of a project by its name, or nothing while the setting turned it off. */
export function localCheckOnly(settings: {
  getFlag(key: string): boolean;
}): (projectName: string) => string | undefined {
  return (projectName) =>
    settings.getFlag(LOCAL_CHECK_ONLY_OFF_FLAG)
      ? undefined
      : LOCAL_CHECK_ONLY[projectName.toLowerCase()];
}
