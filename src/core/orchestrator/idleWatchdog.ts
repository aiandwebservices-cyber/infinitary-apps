import type { TaskEvent, TaskEventKind } from "../storage/taskEventStore";
import type { TaskRecord } from "../storage/taskRecords";
import type { IdleLadderHost } from "./idleLadder";
import { idleNextStep, type NextStepEvent } from "./idleWakes";
import type { Witnesses } from "./reportSort";

/**
 * The idle watchdog (docs/report-sort.md, "The idle watchdog"): an active
 * crewmate that sits idle past the watchdog's minutes gets one of two acts,
 * read from typed facts only.
 *
 * - Its newest event leaves a next step (a decision or card resolved, a
 *   steer) and nothing blocks it: the host steers the
 *   crewmate with that step, once per event.
 * - Nothing is left for it (its change is open and the host watches its
 *   checks, or it declared the work finished) and nothing runs: the crewmate
 *   exits and frees its place. The task stays active, and the next event
 *   on its lane (a failed check, a review finding) resumes it.
 *
 * A task that waits on a real blocker is never woken: a gate, a link that
 * is still open, a card for the captain, a request to the first mate.
 */
export const IDLE_WATCHDOG_MS = 10 * 60 * 1000;

/** What the watchdog adds to the ladder's host (`IdleLadderHost`). */
export type IdleWatchdogHost = {
  /** Let an idle crewmate go and free its place; the task stays active and its lane resumes it. */
  exitCrew?: (taskId: string) => Promise<void> | undefined;
  /** How long an active crewmate may sit idle before the watchdog acts; absent = ten minutes. */
  idleWatchdogMs?: () => number;
  /** Whether the task's crewmate sleeps through a wait for checks or a card (`waitSleep.ts`). */
  waitSleeps?: (taskId: string) => boolean;
};

/**
 * The events whose own work is still owed when nothing follows them. A
 * failed turn is not one: the ladder already routes it (it skips the
 * nudge and wakes the first mate), and a provider's backoff owns its retry.
 */
const NEXT_STEP_EVENTS: ReadonlySet<TaskEventKind> = new Set<NextStepEvent>([
  "decided",
  "card_resolved",
  "steered",
]);

/** Wakes in a row, with no word from the crewmate between, before the ladder's own rungs take over. */
export const WATCHDOG_WAKES = 2;

/** The crewmate speaking ends a run of watchdog wakes. */
const CREWMATE_SPEAKS: ReadonlySet<TaskEventKind> = new Set(["report", "progress", "replied"]);

export type NextStep = { event: NextStepEvent; text: string };

/**
 * The step the task's newest event leaves, when it is owed: the host's own
 * notes and its own steers do not count as the newest event, and a steer of
 * the host's since that event means it was already woken for it.
 */
export function nextStepOf(timeline: readonly TaskEvent[]): NextStep | undefined {
  let woken = false;
  let step: TaskEvent | undefined;
  let wakes = 0;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const event = timeline[index];
    if (!event) continue;
    const hostSteer = event.actor === "supervisor" && event.kind === "steered";
    if (step === undefined) {
      if (hostSteer) woken = true;
      if (hostSteer || (event.actor === "host" && event.kind === "note")) continue;
      if (event.actor === "crewmate" || !NEXT_STEP_EVENTS.has(event.kind)) return undefined;
      step = event;
      continue;
    }
    if (hostSteer) wakes += 1;
    else if (CREWMATE_SPEAKS.has(event.kind) && event.actor === "crewmate") break;
  }
  if (!step || woken || wakes >= WATCHDOG_WAKES) return undefined;
  return { event: step.kind as NextStepEvent, text: step.text };
}

/** Whether the watchdog acted on this task, so the ladder's rungs wait this tick. */
export function idleWatchdog(
  host: IdleLadderHost,
  record: TaskRecord,
  runtime: { crewmate: string } | undefined,
  witnesses: Witnesses,
  now: number,
): boolean {
  const idleSince = record.idleSince;
  if (parks(host, record, runtime, witnesses)) {
    park(host, record);
    return true;
  }
  if (idleSince == null || now - idleSince < (host.idleWatchdogMs?.() ?? IDLE_WATCHDOG_MS)) {
    return false;
  }
  if (blocked(record, witnesses) || inFlight(witnesses)) return false;
  const done = nothingLeft(witnesses);
  const next = nextStepOf(host.tasks.timeline(record.id));
  // A decision on finished work leaves no step: the work is done.
  if (next && !(done && next.event === "decided")) {
    wake(host, record, next, now - idleSince);
    return true;
  }
  if (!runtime || !done) return false;
  exit(host, record);
  return true;
}

/**
 * A turn that ended into a wait the host watches (`waitSleep.ts`): checks it
 * reads, or a card of the task before the captain. Its crewmate exits at
 * once, and the result, steered on its lane, starts it again.
 */
function parks(
  host: IdleLadderHost,
  record: TaskRecord,
  runtime: { crewmate: string } | undefined,
  witnesses: Witnesses,
): boolean {
  if (!runtime || record.idleSince == null || inFlight(witnesses)) return false;
  const watched =
    witnesses.checksWatched || (witnesses.decisionCardOpen && !witnesses.browserWithCaptain);
  return watched && host.waitSleeps?.(record.id) === true;
}

function park(host: IdleLadderHost, record: TaskRecord): void {
  host.recordSort(
    record.id,
    record.title,
    // i18n-exempt: a ledger line the first mate reads, never shown to a person
    "its crewmate exited into a wait the host watches; the result starts it again.",
    "routine",
    // i18n-exempt: a ledger reason the first mate reads, never shown to a person
    "its turn ended while the host watches its checks or its card waits on the captain; the crewmate exited.",
    "idle-watchdog",
    () => void host.exitCrew?.(record.id),
  );
}

/** A real blocker: its end, not this watchdog, moves the task. */
function blocked(record: TaskRecord, witnesses: Witnesses): boolean {
  return (
    record.gate != null ||
    witnesses.inBacklog === true ||
    witnesses.waitsOnUnderway === true ||
    witnesses.waitsOnUnstarted ||
    witnesses.waitsOnStopped === true ||
    witnesses.decisionCardOpen ||
    witnesses.threadAwaitingAuthor ||
    witnesses.answerReady === true ||
    witnesses.captainGateOwed ||
    witnesses.putOff !== undefined ||
    witnesses.reviewOpen === true
  );
}

/** Moving on its own: a turn, a job, a lane row or a hold on its account. */
function inFlight(witnesses: Witnesses): boolean {
  return (
    witnesses.deliverable ||
    witnesses.jobsRunning ||
    witnesses.pendingSettle ||
    witnesses.timedWait ||
    witnesses.accountHeld ||
    witnesses.outOfReach === true
  );
}

/**
 * Its change is open and the host watches its checks, or it declared the
 * work finished. A merge waiting in a line is not here: the ladder tells
 * its crewmate about that line itself.
 */
function nothingLeft(witnesses: Witnesses): boolean {
  return witnesses.checksWatched || witnesses.finishedNoCard === true;
}

function wake(host: IdleLadderHost, record: TaskRecord, next: NextStep, idleMs: number): void {
  const words = idleNextStep(next, idleMs);
  host.recordSort(
    record.id,
    record.title,
    words,
    "routine",
    // i18n-exempt: a ledger reason the first mate reads, never shown to a person
    `idle with a next step left by its newest ${next.event}; woke the crewmate with it.`,
    "idle-watchdog",
    () => {
      void host.steer(record.id, words).catch((caught: unknown) => {
        console.warn("[crew] idle watchdog wake not delivered:", caught);
      });
    },
  );
}

/** The ledger row is the exit's record; the task's own lane, not a note, tells it. */
function exit(host: IdleLadderHost, record: TaskRecord): void {
  host.recordSort(
    record.id,
    record.title,
    // i18n-exempt: a ledger line the first mate reads, never shown to a person
    "its crewmate exited with nothing left to do; the next event on its lane starts it again.",
    "routine",
    // i18n-exempt: a ledger reason the first mate reads, never shown to a person
    "idle with its change waiting on checks or its work finished; the crewmate exited and freed its place.",
    "idle-watchdog",
    () => void host.exitCrew?.(record.id),
  );
}
