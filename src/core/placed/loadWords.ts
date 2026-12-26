import { softHoldWords } from "@shared/holds";
import type { LoadDemand } from "@shared/load";
import { DISK_BRAKE_FLOOR_BYTES } from "./diskBrakeWindow";
import { type LoadLarge, PASSING_WINDOW_MS } from "./loadLine";

const MIB = 1024 ** 2;

export function loadWaitWords(): string {
  return softHoldWords("load-line", "crewmate");
}

/** The warning a waiting wrapper prints for a run whose ask only a nearly empty computer gives. */
export function loadLargeWords(hold: string, demand: LoadDemand, large: LoadLarge): string {
  // i18n-exempt: a command answer served to a model in English
  const asks = [
    ...(large.cpu === undefined ? [] : [`${demand.cpu} of the ${large.cpu} processors`]),
    ...(large.memoryBytes === undefined
      ? []
      : [
          `${Math.ceil(demand.memoryBytes / MIB)} of the ${Math.floor(large.memoryBytes / MIB)} MiB of memory`,
        ]),
  ].join(" and ");
  // i18n-exempt: a command answer served to a model in English
  return `This run asks for ${asks} this computer gives one run with nothing else running. That is more than half, so it starts only when the line is nearly empty, and once it has been first in line for ${PASSING_WINDOW_MS / 60_000} minutes no run behind it starts. If the program can do its work with less, cancel it with infinitary-load-axi cancel ${hold} and run it again asking for less; it joins the end of the line.`;
}

/** What a waiting wrapper prints for a run whose one-at-a-time name another run is going under. */
export function loadNameWords(name: string): string {
  // i18n-exempt: a command answer served to a model in English
  return `Another run named ${name} is going on this computer, and runs of one name go one at a time, whichever task each is of. This run keeps its place, reserves nothing and holds back no other run while it waits; it starts in its usual order once that run ends.`;
}

/** What a waiting wrapper prints for a run its line holds while its disk reads under the floor. */
export function loadDiskWords(): string {
  // i18n-exempt: a command answer served to a model in English
  return `The disk holding this task's work has under ${DISK_BRAKE_FLOOR_BYTES / 1024 ** 3} GiB free, so this computer's line starts one heavy run at a time on that disk, never none; runs already going keep going. This run keeps its place and starts in its usual order once the run going there ends or the disk reads more. Free space this task made and no longer needs, such as build output or downloads in its own folders; the first mate can offer a look for space to free.`;
}
