import { randomBytes } from "node:crypto";
import {
  BATCH_BRANCH_PREFIX,
  BATCH_STATUS_WORDS,
  type BatchAnswer,
  type BatchChange,
  type BatchChecksReading,
  type BatchControl,
  type BatchMember,
  type BatchRebuild,
  type BatchRecord,
  type BatchSendBack,
  type BatchStatus,
  type BatchTrial,
  creditTrailer,
  EMPTY_BATCH_RECORD,
  keepsCommits,
  type MergeWays,
  mergeWait,
  mergeWayFor,
  type OpenBatch,
  SQUASH_ONLY_WORDS,
  withCredit,
} from "@shared/batches";
import {
  type CheckItem,
  checkSnapshotSummary,
  checksThatRan,
  isRedCheckState,
} from "@shared/checkSnapshot";
import { formatTime } from "@shared/i18n/format";
import { englishOf, type Said, wordSaid } from "@shared/i18n/said";
import type { RepoView } from "@shared/repos";
import type { NamingRule } from "@shared/runbooks";
import {
  type Forge,
  ForgeAllowanceSpent,
  type ForgeChange,
  type ForgeCheck,
  type ForgeChecks,
  ForgeError,
  ForgeMergeUnconfirmed,
  type ForgePull,
  isSignInForgeFailure,
  isTransientForgeFailure,
  requestLinkAtRepo,
} from "../forge";
import { gitFailure } from "../workspace/git";
import type { RepoRegistry } from "../workspace/repoRegistry";
import {
  type batchVersionIn,
  type Combined,
  type CombineInput,
  type clashesWithBatch,
  combine as combineChanges,
  generatedOnTop,
  LEFT_OUT_WORDS,
  landedCommits,
  type MergedBase,
  missingCredit,
  pushBatch,
} from "./combine";
import { batchList } from "./description";
import {
  abandoned,
  awaitedJoins,
  batchStatus,
  carried,
  clashesEnded,
  combined,
  declarationsOf,
  declared,
  type EndedClash,
  enqueue,
  fixWaits,
  forms,
  heldVersions,
  hold,
  type LinePlace,
  merged,
  nextBatchAt,
  pausedAt,
  placeOf,
  pruned,
  rebuildStands,
  release,
  reopened,
  repaired,
  resumed,
  reworded,
  type Standing,
  sendBack,
  sentBackOf,
  standing,
  unfixed,
  withBases,
  withdraw,
} from "./line";
import { BatchPractice } from "./practice";
import { BatchRebuilds, stacked } from "./rebuild";
import { BatchStories, batchTitle, trialMark } from "./stories";
import {
  approvedFixInLine,
  type ConfirmedFix,
  followTrial,
  mergedAtTrial,
  startTrial,
  type TrialOwner,
} from "./trial";
import { BATCH_WORDS } from "./words";

export { BATCH_WORDS, batchTitle };

const TIME_OF_DAY: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };

/**
 * One reading of a batch's checks, as alike readings compare equal: each
 * check's name, state, run and finish time, so a rerun that finished
 * between two passes reads as a new result too.
 */
export function checksReadOf(items: readonly ForgeCheck[]): string {
  return JSON.stringify(
    items
      .map((item) => [item.name, item.state, item.run ?? null, item.finishedAt ?? null])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  );
}

/**
 * The checks of a held batch's reading that never ran to an end on its
 * changes, each name once: cancelled, skipped or not finished yet, a manual
 * job nobody started, and a job its project allows to fail that was
 * cancelled. A row that sums up a whole run (`ForgeCheck.summary`) names no
 * check: its jobs are the checks. Undefined when the reading is incomplete,
 * so which checks never ran is not known.
 */
function notRun(checks: ForgeChecks): string[] | undefined {
  if (checks.complete === false || checks.problem || checks.notStarted) return undefined;
  const unfinished = (item: ForgeCheck) =>
    item.summary !== true &&
    (item.state === "cancelled" ||
      item.state === "skipped" ||
      item.state === "pending" ||
      (item.state === "neutral" &&
        (item.manual === true ||
          (item.failureAllowed === true && /^cancell?ed$/.test(item.status ?? "")))));
  return [...new Set(checks.items.filter(unfinished).map((item) => item.name))];
}

/** Why a repair's judgment that the held version passed on a rerun was refused (`declarePassed`). */
export type BatchPassedRefusal = "not-held" | "other-version" | "not-checks" | "sent-back";

export type BatchHeld = {
  repo: RepoView;
  batch: OpenBatch;
  /** Every earlier send-back of the batch's changes, oldest first. */
  sentBack: BatchSendBack[];
};

export type BatchesOptions = {
  repos: Pick<RepoRegistry, "get" | "list" | "recordBatch" | "endNoChecks">;
  forgeFor: (repo: RepoView) => Forge;
  now: () => number;
  /** The active naming runbook's rule, read at each use; null when no naming runbook is on. */
  naming: () => NamingRule | null;
  /** Whether a task's approval still stands at this version: only approved work merges. */
  approved: (taskId: string, head: string, repo: RepoView) => boolean | "former-address";
  /** Whether the task's crew declared that this version runs no checks at all. */
  runsNoChecks: (taskId: string, head: string) => boolean;
  /** Whether a task is still open: a closed task's receipts and notes are dropped. */
  live: (taskId: string) => boolean;
  /**
   * The approved version a task's work merged at, once it closed done. A
   * change built on its approved version then joins with no base left to
   * wait for, checked against that version. Absent, none is merged.
   */
  merged?: (taskId: string) => string | undefined;
  /**
   * For a change built on another task's approved version (`after`) whose
   * task closed without merging: the version it was built on and the newest
   * version that task's approval covered, which the batch must not carry.
   * Absent, none is.
   */
  unmergedBase?: (change: BatchChange) => readonly string[] | undefined;
  /**
   * For a change built on another task's approved version whose task merged:
   * that task's other versions the change's branch may still carry
   * (`CombineInput.mergedBase`). Absent, none is known.
   */
  mergedBase?: (change: BatchChange) => MergedBase | undefined;
  /** A member's story as the batch's pull request shows it, with the words around it. */
  story: (
    member: BatchChange,
    forge: Forge,
  ) => Promise<{ region: string; projectText: string } | undefined>;
  /**
   * These tasks' standing changed (merged, left out, sent back, the only
   * change of a failed batch): each one's kept merge runs again and reads it.
   */
  settle: (taskIds: string[]) => void;
  /**
   * A change was sent back with a reason (`sent`): its crewmate hears why,
   * with every earlier send-back of the same change, oldest first.
   */
  sentBack: (change: BatchMember, sent: BatchSendBack, earlier: BatchSendBack[]) => void;
  /**
   * A change leaves the line because its approval or its batch belongs to
   * the project's former address: unlike a send-back, its approval ends and
   * its crewmate hears why, to ask for fresh approval at the new address.
   */
  addressMoved: (change: BatchChange, reason: string) => void;
  /**
   * A task's change is leaving the line, its open batch or its left-out
   * place because no approval covers it any more (`place`, read before it
   * leaves): the owner tells its crewmate and the first mate once when the
   * approval ended, and nothing when a newer approval stands. Absent,
   * nobody hears it.
   */
  leftLine?: (left: LinePlace) => void;
  /**
   * A left-out change's clash with a change ahead ended because that change
   * merged with its batch, and no rebuild it was told stands: the owner
   * wakes its crewmate to bring it up to date when no approval runs its
   * kept merge. Absent, nobody hears it.
   */
  clashMerged?: (ended: EndedClash) => void;
  /**
   * A change that clashes (`reason`), and its crewmate rebuilds it now: on
   * the open batch's version when it clashes with that batch, left out of
   * it or waiting in line (docs/forge.md, "A change rebuilt on an open
   * batch"), or, while it waits in line, on a practice version of the next
   * batch or the default branch (`BatchRebuild.practice`, "A change rebuilt
   * while it waits"). It hears so once per version of the change and set of
   * changes the version to rebuild on carries, with where to fetch that
   * version and those changes. Absent, nobody hears it.
   */
  rebuild?: (facts: {
    change: Pick<BatchChange, "taskId" | "head">;
    reason: string;
    told: BatchRebuild;
    /** The open batch, where one is open. */
    open?: OpenBatch;
    /** The changes the version to rebuild on carries, in order, with their titles. */
    carries: { taskId: string; title: string }[];
    /**
     * The batch it was told to rebuild on merged while it still sat at the
     * version told (`BatchRebuilds.wakeStanding`): its crewmate hears it even
     * with no approval covering that version, and then needs a new merge card.
     */
    merged?: true;
  }) => void;
  /**
   * Whether passes practice the next batch's combine while changes wait in
   * line, and tell each clashing change's crewmate to rebuild it now
   * (docs/forge.md, "A change rebuilt while it waits"). It needs `rebuild`.
   */
  practice?: boolean;
  /** A batch of several is held: the first mate hears it once. */
  held: (held: BatchHeld) => void;
  /**
   * A held batch's early run with its declared fix failed (`OpenBatch.trial`): the fix's
   * crewmate and the batch's repair hear it once. Absent, nobody hears it.
   */
  trialFailed?: (failed: { repo: RepoView; open: OpenBatch; trial: BatchTrial }) => void;
  /** A line for the Activity feed, as a fact so it follows the language. */
  note: (fact: Said) => void;
  /**
   * The open batch's checks reading changed (`checksReading`): the Batches
   * panel reads the project again. Absent, nobody hears it.
   */
  checksRead?: (repoId: string) => void;
  taskNote: (taskId: string, text: string) => void;
  combine?: (input: CombineInput) => Promise<Combined>;
  /** Whether a change in line clashes with the open batch's version; injectable for a test. */
  clashes?: typeof clashesWithBatch;
  /** Which open batch version a change's branch builds on; injectable for a test. */
  builtOnVersion?: typeof batchVersionIn;
  push?: typeof pushBatch;
  landed?: typeof landedCommits;
  /** The credit each landed commit lost; injectable for a test. */
  creditLost?: typeof missingCredit;
  generated?: typeof generatedOnTop;
  /** A new batch branch's name; injectable for a test. */
  branchName?: () => string;
  /**
   * Read new comments on the open batch's pull request and hand each to the
   * changes it is about (docs/forge.md, "Comments on a pull request").
   * Absent, or with no runbook asking for the comment wake, nothing is read.
   */
  comments?: (input: {
    repo: RepoView;
    open: OpenBatch;
    pull: ForgePull;
    forge: Forge;
  }) => Promise<void>;
};

/**
 * Batches of your own (docs/forge.md, "Batches of your own"): the one
 * writer of a project's line of approved changes and its one open batch.
 * An approved change is a pushed branch with no pull request of its own.
 * When the line holds a change and no batch of this home's is open, the
 * whole line is combined at home, one commit per change, pushed to a
 * branch the app owns and opened as one pull request with the captain's
 * sign-in. The host's own reading decides what happens next: checks passed
 * and mergeable merges it; behind or conflicting combines it again; failed
 * checks hold it until a change is sent back, a declared fix is approved,
 * or its checks run again. The app reruns nothing and files nothing.
 */
export class Batches {
  /** One pass per project at a time; a pass asked for meanwhile runs after it. */
  private readonly passes = new Map<string, Promise<void>>();
  /**
   * Each project's open batch's checks as the last pass read them, by
   * project, kept in memory alone: after a restart the next pass reads them.
   */
  private readonly readings = new Map<string, BatchChecksReading>();

  private readonly rebuilds: BatchRebuilds;
  private readonly practice: BatchPractice;
  private readonly stories: BatchStories;

  constructor(private readonly options: BatchesOptions) {
    this.rebuilds = new BatchRebuilds({
      options,
      record: (repoId) => this.record(repoId),
      save: (repoId, record) => this.save(repoId, record),
      stillAt: (repo) => this.stillAt(repo),
    });
    this.practice = new BatchPractice({
      options,
      record: (repoId) => this.record(repoId),
      save: (repoId, record) => this.save(repoId, record),
      stillAt: (repo) => this.stillAt(repo),
      tellOpen: (repoId, change, reason) => this.rebuilds.tellRebuild(repoId, change, reason),
    });
    this.stories = new BatchStories({ options, label: (repo, open) => this.label(repo, open) });
  }

  /** The open batch's checks as last read at its version; undefined before the first reading. */
  checksReading(repoId: string): BatchChecksReading | undefined {
    const reading = this.readings.get(repoId);
    const open = this.record(repoId).open;
    // An early run with a held batch's fix is read at its own commit (`OpenBatch.trial`).
    return reading && (reading.head === open?.head || reading.head === open?.trial?.head)
      ? reading
      : undefined;
  }

  /** Keeps a pass's reading of the open batch's checks, and says so only when it changed. */
  private read(repoId: string, head: string, items: readonly CheckItem[]): void {
    const failed = items.filter((item) => isRedCheckState(item.state));
    const running = items.filter((item) => item.state === "pending").length;
    const reading: BatchChecksReading = {
      head,
      at: this.options.now(),
      passed: items.length - failed.length - running,
      failed: failed.length,
      running,
      failedNames: failed.map((item) => item.name),
    };
    const before = this.readings.get(repoId);
    this.readings.set(repoId, reading);
    const { at: _at, ...now } = reading;
    if (before) {
      const { at: _then, ...then } = before;
      if (JSON.stringify(then) === JSON.stringify(now)) return;
    }
    this.options.checksRead?.(repoId);
  }

  record(repoId: string): BatchRecord {
    return this.options.repos.get(repoId)?.batch ?? EMPTY_BATCH_RECORD;
  }

  /** What a change's own merge reads of its place; undefined when it has none at that version. */
  standing(repoId: string, taskId: string, head: string): Standing | undefined {
    return standing(this.record(repoId), taskId, head);
  }

  /** Every send-back of a task's change, at any version, oldest first. */
  sentBack(repoId: string, taskId: string): BatchSendBack[] {
    return sentBackOf(this.record(repoId), taskId);
  }

  /** A change's place as its batch check says it; undefined when it has none at that version. */
  status(repoId: string, taskId: string, head: string): BatchStatus | undefined {
    const place = this.standing(repoId, taskId, head);
    // No batch carries an outside pull request that merges alone, so it has no batch check.
    if (!place || (place.state === "left-out" && place.alone)) return undefined;
    // In line while the project's batch gap runs: it says when the next batch starts.
    const record = this.record(repoId);
    const inLine = place.state === "waiting" && place.place === "line";
    // In line while the captain paused new batches, a batch open or not: no time, since none
    // forms until they say.
    if (inLine && record.paused) return { kind: "waiting", words: BATCH_STATUS_WORDS.paused };
    const next =
      inLine && !record.open
        ? nextBatchAt(record, this.options.repos.get(repoId)?.batchGap)
        : undefined;
    return next !== undefined && next > this.options.now()
      ? { kind: "waiting", words: BATCH_STATUS_WORDS.waitingUntil(formatTime(next, TIME_OF_DAY)) }
      : batchStatus(place);
  }

  /**
   * Put an approved change in line and start a pass. A change that carries a
   * repair's declaration of the held batch's fix is marked so, whichever came first.
   */
  async enqueue(repoId: string, change: BatchChange): Promise<void> {
    await this.write(repoId, (record) => {
      // Still a fix after its batch was closed and put back in line, until a batch merges or ends.
      const fix = declarationsOf(record, change).length > 0;
      return enqueue(record, fix ? { ...change, fix: true } : change);
    });
    void this.pass(repoId);
  }

  /**
   * A task's approval ended, or the task closed: its change leaves the line
   * and the batch. `only` names the change the ended approval covered, read
   * in the same write that withdraws it, so another change of the task in
   * its place stays.
   */
  async withdraw(
    repoId: string,
    taskId: string,
    only?: (place: LinePlace) => boolean,
  ): Promise<void> {
    let left: LinePlace | undefined;
    const changed = await this.write(repoId, (record) => {
      left = placeOf(record, taskId);
      if (only && (!left || !only(left))) {
        left = undefined;
        return record;
      }
      const next = withdraw(record, taskId);
      return JSON.stringify(next) === JSON.stringify(record) ? record : next;
    });
    if (left) this.options.leftLine?.(left);
    if (changed) void this.pass(repoId);
  }

  /**
   * A change's story was confirmed on its pushed branch at `head`, as a
   * story revised under a kept approval is. The version already waiting
   * keeps its place and takes the story's title and words, and the pull
   * request that carries it is described again from the story as it reads
   * now; any other version of the task leaves the line and the batch.
   */
  async revise(
    repoId: string,
    change: Omit<ConfirmedFix, "branch"> & Partial<Pick<ConfirmedFix, "branch">>,
  ): Promise<void> {
    let member = false;
    const changed = await this.write(repoId, (record) => {
      const next = reworded(record, change);
      member = Boolean(next.open?.members.some((entry) => entry.taskId === change.taskId));
      // A story can read differently under the same title and words.
      if (member) this.stories.described.delete(repoId);
      return JSON.stringify(next) === JSON.stringify(record) ? record : next;
    });
    // A held batch's declared fix starts the batch's own checks with it (`startTrial`).
    const { branch } = change;
    if (branch)
      void this.serial(repoId, () => startTrial(this.trials, repoId, { ...change, branch })).catch(
        (caught: unknown) => console.warn(`[batches] ${repoId}: ${gitFailure(caught)}`),
      );
    if (changed || member) void this.pass(repoId);
  }

  /** What an early run with a held batch's fix reaches of this owner (`TrialOwner`). */
  private get trials(): TrialOwner {
    return {
      options: this.options,
      record: (repoId) => this.record(repoId),
      save: (repoId, record) => this.save(repoId, record),
      recombine: (repo, record, join) => this.recombine(repo, record, join),
      follow: (repo, record) => this.follow(repo, record),
      pushedHead: (forge, branch) => this.pushedHead(forge, branch),
      read: (repoId, head, items) => this.read(repoId, head, items),
      label: (repo, open) => this.label(repo, open),
      atBatchAddress: (repo, open) => this.atBatchAddress(repo, open),
      stillAt: (repo) => this.stillAt(repo),
      generated: (repo, branch, head, pushed) => this.writeGenerated(repo, branch, head, pushed),
      describe: async (repo, open, forge) => {
        if (this.stories.described.get(repo.id) !== trialMark(open.head))
          await this.stories.describe(repo, open, forge, true);
      },
    };
  }

  /**
   * A repair declares its own change the held batch's fix: approved, it joins that batch's held
   * changes alone and ends the hold; the changes waiting in line form the next batch. One already waiting in line is marked now
   * and joins on this pass; one approved later, as it goes in line (`at`: its commit as
   * declared). Refused in words when no batch is held, or not at the version its task read.
   */
  async declareFix(
    repoId: string,
    taskId: string,
    at?: string,
    held?: string,
  ): Promise<string | undefined> {
    let refused: string | undefined;
    await this.write(repoId, (record) => {
      const hold = record.open?.hold;
      if (!hold) refused = "No batch of this project is held, so there is nothing to fix.";
      else if (held && hold.head !== held) refused = BATCH_WORDS.ended;
      // The task that declared the fix is the hold's repair (`OpenBatch.repair`).
      return refused ? record : repaired(declared(record, taskId, at), taskId);
    });
    if (!refused) void this.pass(repoId);
    return refused;
  }

  /**
   * The task repairing the project's held batch (`OpenBatch.repair`): the
   * one the first mate started with the `repairs_batch` mark, or one whose
   * batch declaration answered the hold. It stays recorded while that task
   * is open and the batch is, and the Batches panel and Settings name it.
   * Refused in words when no batch of this project is held.
   */
  async markRepair(repoId: string, taskId: string): Promise<string | undefined> {
    let refused: string | undefined;
    await this.write(repoId, (record) => {
      if (!record.open?.hold) {
        refused = BATCH_WORDS.noRepairHeld;
        return record;
      }
      return repaired(record, taskId);
    });
    return refused;
  }

  /**
   * A repair judged that the held batch's version `head` passed on a rerun
   * of its failed checks: those checks are answered at that version, and the
   * batch merges once every other check passed, before any declared fix,
   * which goes to the next batch; `fix` declares the repair's own change
   * that fix in the same write. Refused, by why, when the batch is not
   * held for its checks at that version, or when it waits for a fix after a
   * send-back, since its version still carries the changes sent back.
   */
  async declarePassed(
    repoId: string,
    head: string,
    /** The repair's own task, when it declares its change the fix in the same answer. */
    fix?: string,
    /** The task that declared it, recorded as the hold's repair (`OpenBatch.repair`). */
    by?: string,
    /** The commit `fix` had committed as it declared it (`fixHeads`). */
    at?: string,
  ): Promise<BatchPassedRefusal | undefined> {
    let refused: BatchPassedRefusal | undefined;
    await this.write(repoId, (record) => {
      const open = record.open;
      if (!open?.hold) refused = "not-held";
      else if (open.hold.head !== head || open.head !== head) refused = "other-version";
      else if (open.hold.reason !== "checks") refused = "not-checks";
      else if (open.awaits !== undefined) refused = "sent-back";
      if (refused || !open?.hold) return record;
      const passed = { ...record, open: { ...open, passed: { head, checks: open.hold.checks } } };
      const next = by ? repaired(passed, by) : passed;
      return fix ? declared(next, fix, at) : next;
    });
    if (!refused) void this.pass(repoId);
    return refused;
  }

  /**
   * A by-hand answer to a held batch, or Try again on a batch waiting on a
   * merge its host still reads as running (`mergeWait`), from Settings, the
   * Batches panel, the first mate or a repair. Try again on a hold combines the batch again at
   * a new version on the same pull request with its approved fixes and
   * nothing else from the line, so its checks run again; on a wait it closes
   * that pull request first and combines on a new one (`replaceWaited`). A
   * send-back, on a hold only, takes each named change out with its reason,
   * and the rest combine again with the approved fixes alone; one that
   * leaves nothing to combine ends the batch. Answers the refusal in English words, as
   * the first mate and a repair read it, or nothing.
   *
   * A repair that sends changes back and declares its own change the fix in one declaration
   * names that task as `fix`, at the commit `at` it had committed (`fixHeads`): the named
   * changes leave, and the batch stays held at its version, combining nothing, until the fix
   * is approved and joins with the rest alone.
   */
  async answer(
    repoId: string,
    answer: BatchAnswer,
    fix?: string,
    /** A repair's own task, when its declaration sent changes back: recorded as the hold's repair. */
    by?: string,
    at?: string,
  ): Promise<string | undefined> {
    const refused = await this.answered(repoId, answer, fix, by, at);
    return refused === undefined || typeof refused === "string" ? refused : englishOf(refused);
  }

  /** The same answer for Settings, where a refusal fails the request with its words, in the captain's language where it has them. */
  async answerOrThrow(repoId: string, answer: BatchAnswer): Promise<{ ok: true }> {
    const refused = await this.answered(repoId, answer);
    if (refused)
      throw new Error(
        typeof refused === "string" ? refused : (wordSaid(refused) ?? englishOf(refused)),
      );
    return { ok: true };
  }

  /** An answer's refusal as its owner words it: English words, or a fact worded where it is shown. */
  private async answered(
    repoId: string,
    answer: BatchAnswer,
    fix?: string,
    by?: string,
    at?: string,
  ): Promise<string | Said | undefined> {
    const refused = await this.serial(repoId, async (): Promise<string | Said | undefined> => {
      const repo = this.options.repos.get(repoId);
      let record = this.record(repoId);
      const open = record.open;
      // A merge the host still reads as running takes Try again alone (`mergeWait`).
      const waiting = answer.action === "try-again" && mergeWait(open)?.head === answer.head;
      if (!repo || !open || (!waiting && open.hold?.head !== answer.head)) return BATCH_WORDS.ended;
      if (!this.atBatchAddress(repo, open)) return BATCH_WORDS.ended;
      const inLine = approvedFixInLine(this.options, repo, record);
      if (inLine !== record) record = this.save(repoId, inLine);
      const label = this.label(repo, open);
      if (answer.action === "try-again") {
        if (waiting) {
          // The pass's own reading first: a merge that finished or was queued meanwhile is
          // followed as it is, and the first merge is never sent again. One the host says
          // failed meanwhile holds the batch at this version, so Try again goes on below
          // as on any hold, on the same pull request.
          record = await this.follow(repo, record);
          const now = record.open;
          // The reading itself moved a batch whose changes left or changed (`settleUnconfirmed`).
          if (now && now.branch !== open.branch) return undefined;
          if (now && mergeWait(now)?.head === answer.head) {
            const refusal = await this.replaceWaited(repo, record);
            if (refusal) return refusal;
            this.clashesEnded(repoId);
            // The new pull request's own line on the feed says what happened; the retried
            // line would say the closed one's checks run again.
            return undefined;
          }
          if (now?.hold?.head !== answer.head) return BATCH_WORDS.ended;
        }
        await this.recombine(repo, release(record), "retry");
        this.clashesEnded(repoId);
        this.options.note(BATCH_WORDS.retried(repo.name, label));
        return undefined;
      }
      const missing = answer.changes.find(
        (change) => !open.members.some((member) => member.taskId === change.taskId),
      );
      if (missing) return BATCH_WORDS.notMember(missing.taskId);
      // One send-back per change: a change named twice, by its key and its id or by a repeated
      // row, would count one removal as two.
      const twice = answer.changes.find(
        (change, at) => answer.changes.findIndex((each) => each.taskId === change.taskId) !== at,
      );
      if (twice) return BATCH_WORDS.namedTwice(twice.taskId);
      // The repair whose declaration this is stays the batch's repair through the combine.
      let next = by ? repaired(record, by) : record;
      const sent: { member: BatchMember; entry: BatchSendBack; earlier: BatchSendBack[] }[] = [];
      for (const change of answer.changes) {
        const member = open.members.find((entry) => entry.taskId === change.taskId) as BatchMember;
        const earlier = sentBackOf(next, change.taskId);
        const done = sendBack(next, change.taskId, member, change.reason, this.options.now());
        next = done.record;
        sent.push({ member, entry: done.sent, earlier });
      }
      // Held for the fix: the next pass combines once it is approved (`follow`).
      this.save(
        repoId,
        fix
          ? declared({ ...next, open: { ...(next.open as OpenBatch), awaits: fix } }, fix, at)
          : next,
      );
      for (const { member, entry, earlier } of sent) {
        this.options.note(BATCH_WORDS.sentBack(repo.name, member.title, entry.reason));
        this.options.taskNote(member.taskId, BATCH_WORDS.sentBackTask(entry.reason));
        this.options.sentBack(member, entry, earlier);
      }
      // Each kept approval reads its version sent back, as a failed batch of one's does.
      this.options.settle(sent.map(({ member }) => member.taskId));
      if (fix) return undefined;
      await this.recombine(repo, next, "fixes");
      this.clashesEnded(repoId);
      return undefined;
    });
    if (!refused && fix) void this.pass(repoId);
    return refused;
  }

  /**
   * The captain's control of a project's batches (docs/forge.md, "Batch controls"), from the
   * Batches panel or the first mate. Start now forms the next batch at once from the whole
   * line, whatever the gap or a pause, and the gap counts from it. Pause holds new batches
   * past the gap until Resume or Start now; Resume lets the next pass form one once the gap
   * passed. Stop closes the open batch's pull request at the version it names, reads it
   * back, deletes its branch and puts its changes back at the front of the line with their
   * approvals, and pauses new batches. A held batch is answered by its repair or Try again,
   * never stopped, and a batch in the host's merge queue or whose merge was sent is past
   * stopping. Answers the refusal, worded where it is shown, or nothing.
   */
  async control(repoId: string, control: BatchControl): Promise<Said | undefined> {
    let settled: string[] = [];
    let stopped: { repo: RepoView; open: OpenBatch } | undefined;
    const refused = await this.serial(repoId, async (): Promise<Said | undefined> => {
      const repo = this.options.repos.get(repoId);
      const record = this.record(repoId);
      if (!repo) return BATCH_WORDS.controlNotBatched(repoId);
      if (control.control === "stop") {
        const open = record.open;
        if (!open || open.head !== control.head || !this.atBatchAddress(repo, open))
          return BATCH_WORDS.stopEnded;
        const label = this.label(repo, open);
        if (open.hold) return BATCH_WORDS.stopHeld(label);
        if (open.queued === open.head) return BATCH_WORDS.stopQueued(label);
        if (open.unconfirmed) return BATCH_WORDS.stopUnconfirmed(label);
        if (open.number === undefined) return BATCH_WORDS.stopOpening;
        const closed = await this.closeAndReadBack(repo, record, (at) =>
          reopened(record, at, true),
        ).catch((caught: unknown) => {
          // The close may have gone through though its reading failed, and a later pass takes
          // a closed pull request back into the line, so the pause the captain asked for is
          // saved now: no new batch forms from it whatever that reading finds.
          console.warn("[batches] could not read a stopped batch back:", caught);
          this.save(repoId, pausedAt(this.record(repoId), this.options.now()));
          settled = record.line.map((change) => change.taskId);
          return "unread" as const;
        });
        if (closed === "unread") return BATCH_WORDS.stopUnread(label);
        if (closed === "ended") return BATCH_WORDS.stopEnded;
        if (closed === "still-open") return BATCH_WORDS.stopStillOpen(label);
        settled = [...open.members, ...record.line].map((change) => change.taskId);
        stopped = { repo, open };
        return undefined;
      }
      if (repo.delivery !== "queue-pr") return BATCH_WORDS.controlNotBatched(repo.name);
      if (control.control === "pause") {
        this.save(repoId, pausedAt(record, this.options.now()));
        settled = record.line.map((change) => change.taskId);
        return undefined;
      }
      if (control.control === "resume") {
        this.save(repoId, resumed(record));
        settled = record.line.map((change) => change.taskId);
        return undefined;
      }
      if (record.open)
        return BATCH_WORDS.startOpen(
          repo.name,
          this.label(repo, record.open),
          record.paused !== undefined,
        );
      // The whole line, as a pass forms it once the gap passed, never only part of it.
      if (carried(record, "none", (taskId) => !this.options.live(taskId)).length === 0)
        return BATCH_WORDS.startEmpty(repo.name);
      const formed = await this.recombine(repo, this.save(repoId, resumed(record)), "none");
      this.clashesEnded(repoId);
      if (!formed.open) settled = record.line.map((change) => change.taskId);
      return undefined;
    });
    if (settled.length) this.options.settle(settled);
    if (stopped) await this.cancelChecks(stopped.repo, stopped.open);
    if (!refused && control.control === "resume") void this.pass(repoId);
    return refused;
  }

  /**
   * Cancel the runs still going at a stopped batch's version, once its pull request read
   * closed: they can no longer merge anything. Outside the project's turn, since nothing
   * here changes its record; a refusal is one Activity line and the stop stands.
   */
  private async cancelChecks(repo: RepoView, open: OpenBatch): Promise<void> {
    const forge = this.options.forgeFor(repo);
    if (!forge.cancelChecks) return;
    try {
      await forge.cancelChecks({
        number: open.number,
        branch: open.branch,
        headSha: open.head,
        url: open.url ?? null,
      });
    } catch (caught) {
      this.options.note(
        BATCH_WORDS.checksNotCancelled(
          repo.name,
          this.label(repo, open),
          caught instanceof Error ? caught.message : String(caught),
        ),
      );
    }
  }

  /** The same control for a request, where a refusal fails it with its words in the captain's language. */
  async controlOrThrow(repoId: string, control: BatchControl): Promise<{ ok: true }> {
    const refused = await this.control(repoId, control);
    if (refused) throw new Error(wordSaid(refused) ?? englishOf(refused));
    return { ok: true };
  }

  /** Every project with a line, a batch or receipts takes one pass. */
  async sweep(): Promise<void> {
    await Promise.all(
      this.options.repos
        .list()
        .filter((repo) => repo.batch !== undefined)
        .map((repo) => this.pass(repo.id)),
    );
  }

  /** One step of a project's line and batch, from what the host reads now. */
  pass(repoId: string): Promise<void> {
    return this.serial(repoId, () => this.step(repoId)).catch((caught: unknown) => {
      // A sign-in, the network or a busy host: the next pass reads again.
      if (!isSignInForgeFailure(caught) && !isTransientForgeFailure(caught))
        console.warn(
          `[batches] ${repoId}: ${caught instanceof ForgeError ? caught.message : gitFailure(caught)}`,
        );
    });
  }

  /**
   * One change to a project's record, in turn with its passes. A pass
   * carries the record it read through its work where the project lives
   * and saves what it derived, so a change written beside a running pass
   * would be lost at that save: every writer takes its turn instead.
   * Answers whether the record changed.
   */
  private write(repoId: string, change: (record: BatchRecord) => BatchRecord): Promise<boolean> {
    return this.serial(repoId, async () => {
      const record = this.record(repoId);
      const next = change(record);
      if (next === record) return false;
      this.save(repoId, next);
      return true;
    });
  }

  private async serial<T>(repoId: string, run: () => Promise<T>): Promise<T> {
    const prior = this.passes.get(repoId) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(run);
    const settled = next.then(
      () => {},
      () => {},
    );
    this.passes.set(repoId, settled);
    try {
      return await next;
    } finally {
      if (this.passes.get(repoId) === settled) this.passes.delete(repoId);
    }
  }

  private async step(repoId: string): Promise<void> {
    const repo = this.options.repos.get(repoId);
    if (!repo) return;
    let record = this.record(repoId);
    const former = record.open;
    if (former && !this.atBatchAddress(repo, former)) {
      const { open: _former, formed: _formed, ...next } = unfixed(record, record.fixes ?? []);
      record = this.save(repoId, next);
      const reason =
        "the batch belongs to a former or unverified project address; confirm the change at the approved address and request fresh approval";
      for (const member of former.members) {
        this.options.taskNote(member.taskId, BATCH_WORDS.sentBackTask(reason));
        this.options.addressMoved(member, reason);
      }
    }
    const before = record;
    record = pruned(record, this.options.live);
    if (record.open?.hold && record.open.awaits === "" && before.open?.awaits)
      this.options.note(BATCH_WORDS.fixClosed(repo.name, this.label(repo, record.open)));
    record = this.withCurrentApprovals(repo, record);
    this.save(repoId, record);
    // Only a line with an ordinary change and a batch version to build on waits on git here.
    if (
      ((record.open?.members.length && !record.open.hold) || record.rebuilds?.length) &&
      record.line.some((entry) => !entry.onBatch && !entry.fix && !stacked(entry))
    )
      record = await this.rebuilds.markRebuilt(repo, record);
    if (record.open) record = await this.follow(repo, record);
    if (record.rebuilds?.some((told) => told.merged))
      record = await this.rebuilds.wakeStanding(repo, this.options.forgeFor(repo));
    if (forms(record, repo.batchGap, this.options.now()))
      record = await this.recombine(repo, record, "none");
    await this.rebuilds.tryLine(repo);
    this.clashesEnded(repoId);
    if (this.options.practice) await this.practice.run(repo);
  }

  /** A kept approval covers a version only at its approved repository. */
  private withCurrentApprovals(repo: RepoView, record: BatchRecord): BatchRecord {
    let next = record;
    for (const entry of [...record.line, ...(record.open?.members ?? [])]) {
      const approved = this.options.approved(entry.taskId, entry.head, repo);
      if (approved === true) continue;
      const left = placeOf(next, entry.taskId);
      next = withdraw(next, entry.taskId);
      if (left && approved === false) this.options.leftLine?.(left);
      if (approved === "former-address") {
        const reason =
          "its approval belongs to the project's former address; confirm the change at the approved address and request fresh approval";
        this.options.taskNote(entry.taskId, BATCH_WORDS.sentBackTask(reason));
        this.options.addressMoved(entry, reason);
      }
    }
    return next;
  }

  /**
   * A change left out only for a clash with a change ahead of it hears once
   * when that clash ends: the change ahead merged, so the left-out one can
   * be brought up to date now, or it left, so the same version goes back
   * in line. Its kept merge runs again and reads which.
   */
  private clashesEnded(repoId: string): void {
    const { record, ended } = clashesEnded(this.record(repoId), LEFT_OUT_WORDS.conflict);
    if (ended.length === 0) return;
    this.save(repoId, record);
    for (const entry of ended) {
      // Its crewmate was told to rebuild on the batch that merged, and that rebuild stands.
      if (entry.how === "merged" && entry.rebuilt) continue;
      this.options.taskNote(
        entry.taskId,
        entry.how === "merged" ? BATCH_WORDS.clashMerged : BATCH_WORDS.clashLeft,
      );
      // A version already told to bring it up to date with the default branch hears that once.
      if (entry.how === "merged" && !entry.mainTold) this.options.clashMerged?.(entry);
    }
    // One whose rebuild stands since that batch merged keeps waiting for its rebuilt version.
    const read = ended.filter((entry) => !(entry.how === "merged" && entry.rebuilt));
    if (read.length) this.options.settle(read.map((entry) => entry.taskId));
  }

  private stillAt(repo: RepoView): boolean {
    return this.options.repos.get(repo.id)?.origin === repo.origin;
  }

  /** Never reuse a batch number or branch in another repository. */
  private atBatchAddress(repo: RepoView, open: OpenBatch): boolean {
    const current = this.options.repos.get(repo.id);
    return (
      !!current &&
      current.origin === repo.origin &&
      (open.origin !== undefined
        ? open.origin === current.origin
        : !!open.url && requestLinkAtRepo(current, open.url))
    );
  }

  /** The open batch, from the host's reading of its pull request and checks. */
  private async follow(repo: RepoView, record: BatchRecord): Promise<BatchRecord> {
    const forge = this.options.forgeFor(repo);
    let open = record.open as OpenBatch;
    if (!this.atBatchAddress(repo, open)) return record;
    // A merge that may still finish takes whatever the branch holds then (`settleUnconfirmed`).
    const sent = open.unconfirmed?.head === open.head;
    // Every member left: the line takes the batch's branch and pull request, or it ends,
    // unless the batch waits for its repair's fix, which it takes the same way once approved.
    // While the captain paused new batches the line keeps waiting and the batch ends.
    if (open.members.length === 0 && !sent && !(open.hold && open.awaits !== undefined))
      return record.line.length && !record.paused
        ? this.recombine(repo, record, "line")
        : this.abandon(repo, record, forge);
    if (open.number === undefined) {
      // A crash between the push and the pull request's confirmation: read before writing.
      const found = await forge.changeFor(open.branch);
      const opened = found ? undefined : await this.stories.openRequest(open, forge);
      const change = found ?? (opened as { change: ForgeChange }).change;
      if (change.number === undefined) return record;
      open = { ...open, number: change.number, url: forge.url(change) };
      record = this.save(repo.id, { ...record, open });
      this.options.note(BATCH_WORDS.formed(repo.name, this.label(repo, open), open.members.length));
      // A pull request this pass opened carries the batch's words as sent, and the stories
      // past its description follow in comments.
      if (opened && (await this.stories.continueIn(forge, change.number, opened.comments, true)))
        this.stories.wrote(repo, open, opened.missing);
    }
    if (!forge.pull) return record;
    const pull = await forge.pull(open.number as number);
    if (
      !this.atBatchAddress(repo, open) ||
      pull.number !== open.number ||
      (pull.branch && pull.branch !== open.branch)
    )
      return record;
    if (pull.merged) {
      // Merged by hand where the project lives at the early run's commit: it carried the fix.
      const ran = mergedAtTrial(record, pull.headSha);
      if (ran) return this.finish(repo, this.save(repo.id, ran), forge, pull.mergedSha);
      return pull.headSha === open.head ? this.finish(repo, record, forge, pull.mergedSha) : record;
    }
    if (pull.state === "closed") {
      // Closed where the project lives without a merge: the changes go back in line.
      await forge.deleteBranch?.(open.branch).catch(() => {});
      const saved = this.save(repo.id, reopened(record, this.options.now()));
      this.rebuilds.settleTold(saved, open.branch);
      return saved;
    }
    // A comment reading that fails is read again on a later pass; the batch goes on.
    await this.options.comments?.({ repo, open, pull, forge }).catch((caught: unknown) => {
      console.warn("[batches] could not read the batch's comments:", caught);
    });
    // An early run with the held batch's fix decides first, while it still answers the batch.
    if (open.trial) {
      const tried = await followTrial(this.trials, repo, record, forge, pull);
      if (tried) return tried;
      record = this.record(repo.id);
      open = record.open as OpenBatch;
    }
    // A held batch whose repair sent changes back beside its own fix waits for that fix,
    // so it is combined once, with the fix, and never merges what was sent back meanwhile.
    if (open.hold && open.awaits !== undefined) {
      if (!awaitedJoins(record)) return record;
      return this.recombine(repo, record, "fixes");
    }
    if (sent) return this.settleUnconfirmed(repo, record, forge, open);
    if (open.stale) return this.recombine(repo, record, "none");
    if (pull.headSha !== open.head) {
      // A pull request can trail its branch for a moment after a push: the
      // next pass reads on. A branch that itself is elsewhere carries a
      // version this record never kept (a push whose record was lost, or a
      // commit that is no approved change), so the batch is combined again
      // over what the host holds now.
      const pushed = await this.pushedHead(forge, open.branch);
      if (pushed === open.head) return record;
      // The project's own checks may add one commit of generated files on top: it stands
      // as the batch's version, and the checks run on it (docs/forge.md, "A generated commit").
      const taken = pushed ? await this.takeGenerated(repo, record, pushed) : undefined;
      if (taken) return taken;
      return this.recombine(repo, record, "none", pushed);
    }
    if (open.queued === open.head && forge.inHostQueue) {
      // The host's own merge queue took this version: it is read there, never sent again.
      if (await forge.inHostQueue(open.number as number)) return record;
      // The host may have merged or closed it between the two reads.
      const after = await forge.pull(open.number as number);
      if (after.merged)
        return after.number === open.number &&
          after.headSha === open.head &&
          (!after.branch || after.branch === open.branch)
          ? this.finish(repo, record, forge, after.mergedSha)
          : record;
      if (after.state !== "open") return record;
      // Removed without a merge: held with the host's verdict until a person answers.
      const { queued: _queued, ...left } = open;
      const detail = BATCH_WORDS.removed(forge.place ?? BATCH_WORDS.host);
      const held = hold(
        { ...record, open: left },
        { at: this.options.now(), head: open.head, reason: "merge-way", checks: [], detail },
      );
      this.save(repo.id, held.record);
      if (held.fresh)
        this.options.note(BATCH_WORDS.removedHeld(repo.name, this.label(repo, open), forge.place));
      return held.record;
    }
    // A held batch's approved fix joins it alone; the changes waiting in line form the next
    // batch. A batch held for its checks reads them first: a version that passes on a rerun
    // merges as it is, and the fix goes to the next batch.
    if (fixWaits(record) && open.hold?.reason !== "checks")
      return this.recombine(repo, record, "fixes");
    if (this.stories.described.get(repo.id) !== open.head)
      await this.stories.describe(repo, open, forge);
    const change: ForgeChange = {
      number: pull.number,
      url: open.url ?? null,
      branch: open.branch,
      headSha: open.head,
      title: pull.title ?? this.stories.title(open.members),
    };
    const checks = await forge.checks(change);
    // A check that ran on the batch pull request ends the project's record
    // that it runs none, as on a change's own pull request.
    const [ran] = repo.noChecks ? checksThatRan(checks.items) : [];
    if (ran)
      this.options.repos.endNoChecks(repo.id, { check: ran.name, change: forge.label(change) });
    // The same reading a change's own pull request takes: every check passed
    // or skipped is green, and a reading where no check ran - none at all, or
    // only skipped ones - is green only where every member's own version was
    // declared to run none. The failed checks the repair judged passed on a
    // rerun are answered at this version; any other check, one that fails
    // later included, still counts.
    const answered = open.passed?.head === open.head ? open.passed.checks : [];
    const items = checks.items.map((item) =>
      isRedCheckState(item.state) && answered.includes(item.name)
        ? { ...item, state: "success" as const }
        : item,
    );
    const summary = checkSnapshotSummary({
      headSha: open.head,
      items,
      ...(checks.complete !== undefined ? { complete: checks.complete } : {}),
      ...(checks.problem ? { problem: checks.problem } : {}),
      absenceDeclared: open.members.every((member) =>
        this.options.runsNoChecks(member.taskId, member.head),
      ),
    });
    const failed = items.filter((item) => isRedCheckState(item.state));
    this.read(repo.id, open.head, items);
    // A reading unlike the one the host refused the merge under is the next check result;
    // kept on the hold, since a pending reading between two alike green ones counts too.
    const refusal =
      open.hold?.reason === "merge-way" && open.hold.head === open.head ? open.hold : undefined;
    if (
      refusal?.checksRead !== undefined &&
      !refusal.rechecked &&
      refusal.checksRead !== checksReadOf(items)
    ) {
      record = this.save(repo.id, {
        ...record,
        open: { ...open, hold: { ...refusal, rechecked: true } },
      });
      open = record.open as OpenBatch;
    }
    if (summary.overall === "red") {
      const never = notRun(checks);
      const held = hold(record, {
        at: this.options.now(),
        head: open.head,
        reason: "checks",
        checks: failed.map((item) => item.name),
        ...(never ? { notRun: never } : {}),
      });
      // Failed again with its approved fix waiting: the fix joins now, and no repair is woken.
      if (fixWaits(held.record))
        return this.recombine(repo, this.save(repo.id, held.record), "fixes");
      if (held.fresh) this.heldNow(repo, this.save(repo.id, held.record));
      else if (held.record !== record) this.save(repo.id, held.record);
      return held.record;
    }
    // Checks that run again end a hold of failed checks: the repair judged a flake.
    if (open.hold?.reason === "checks") record = this.save(repo.id, release(record));
    if (summary.overall === "pending") return record;
    // The host's own reading of a moved default branch, with no rule of the app's.
    if (pull.readiness === "behind" || pull.readiness === "conflict")
      return this.recombine(repo, record, "none");
    // A merge the host refused at this version waits for the next check result there, then
    // goes again; one refused before that was recorded waits for Try again.
    if (open.hold?.reason === "merge-way" && open.hold.head === open.head && open.hold.detail) {
      if (!open.hold.rechecked) return record;
      record = this.save(repo.id, release(record));
    }
    // A rule of the default branch holds it, such as a required review or
    // signed commits: nothing is sent, and the batch says so once.
    if (pull.readiness === "blocked") {
      const held = hold(record, {
        at: this.options.now(),
        head: open.head,
        reason: "rules",
        checks: [],
      });
      if (held.fresh) {
        this.save(repo.id, held.record);
        this.options.note(BATCH_WORDS.blocked(repo.name, this.label(repo, open), forge.place));
      }
      return held.record;
    }
    // The host lets it through again: a hold of its rules ends by itself.
    if (open.hold?.reason === "rules") record = this.save(repo.id, release(record));
    if (pull.readiness !== "clean") return record;
    return this.merge(repo, record, forge, change, checksReadOf(items));
  }

  /**
   * A merge sent at this version whose outcome the host did not confirm,
   * the pull request still open: never sent again. The host's merge queue
   * holding it reads as queued; the host's own word that the merge failed,
   * or no word at all, holds the batch with nothing sent until Try again;
   * a merge the host still reports as running waits, shown from the first
   * such reading with Try again (`mergeWait`). A batch whose changes left,
   * or whose words changed, while that merge runs moves to a new pull
   * request as Try again does, or keeps waiting where the host did not
   * close it, since its merge could take a new version whose checks never ran.
   */
  private async settleUnconfirmed(
    repo: RepoView,
    record: BatchRecord,
    forge: Forge,
    open: OpenBatch,
  ): Promise<BatchRecord> {
    const { unconfirmed, ...rest } = open;
    const number = open.number as number;
    if (forge.inHostQueue && (await forge.inHostQueue(number))) {
      const next = this.save(repo.id, { ...record, open: { ...rest, queued: open.head } });
      this.options.note(BATCH_WORDS.queued(repo.name, this.label(repo, open), forge.place));
      return next;
    }
    const task = unconfirmed?.mergeTask;
    const refused =
      task && forge.mergeTaskRefused ? await forge.mergeTaskRefused(number, task) : !task;
    // The host's own merge is still running: the next pass reads it again. From the first
    // such reading Settings shows the wait with Try again, and the feed says it once, since a
    // host can read a merge that never ends as running too.
    if (!refused) {
      if (open.stale || open.members.length === 0) {
        await this.replaceWaited(repo, record);
        const now = this.record(repo.id);
        if (now.open?.branch !== open.branch) return now;
      }
      if (unconfirmed?.pending !== undefined) return record;
      const waiting = this.save(repo.id, {
        ...record,
        open: {
          ...open,
          unconfirmed: { head: open.head, ...unconfirmed, pending: this.options.now() },
        },
      });
      this.options.note(BATCH_WORDS.mergeRunning(repo.name, this.label(repo, open), forge.place));
      return waiting;
    }
    const place = forge.place ?? BATCH_WORDS.host;
    const detail = task ? BATCH_WORDS.notMerged(place) : BATCH_WORDS.unconfirmed(place);
    const held = hold(
      { ...record, open: rest },
      { at: this.options.now(), head: open.head, reason: "merge-way", checks: [], detail },
    );
    this.save(repo.id, held.record);
    if (held.fresh)
      this.options.note(
        task
          ? BATCH_WORDS.refused(repo.name, this.label(repo, open), detail)
          : BATCH_WORDS.unanswered(repo.name, this.label(repo, open), forge.place),
      );
    return held.record;
  }

  /**
   * Try again, or a pass whose batch's changes left or changed, on a merge
   * the host still reads as running (`mergeWait`): that merge may still
   * finish, and a host whose merge names no version would merge whatever its
   * branch holds then, so no new version goes on its pull request. The pull
   * request is closed first and read again; once it reads closed, it is kept
   * as closed, its branch goes and its changes combine with the line on a
   * new branch and pull request, or alone while new batches are paused. A close the host refused or did not take keeps
   * the wait and answers so; a merge that finished meanwhile is recorded as
   * merged. Answers the refusal, or nothing once the new batch is combined.
   */
  private async replaceWaited(
    repo: RepoView,
    record: BatchRecord,
  ): Promise<string | Said | undefined> {
    const open = record.open as OpenBatch;
    const closed = await this.closeAndReadBack(repo, record, (at) => reopened(record, at));
    if (closed === "ended") return BATCH_WORDS.ended;
    if (closed === "still-open")
      return BATCH_WORDS.stillOpen(this.label(repo, open), this.options.forgeFor(repo).place);
    if (!closed.paused) {
      await this.recombine(repo, closed, "line");
      return undefined;
    }
    // While the captain paused new batches, the waited batch's own changes go up again and
    // the rest of the line keeps waiting behind whatever of them the combine left out.
    // The line is saved without the rest first, so whatever the combine saves or throws,
    // the rest goes back exactly once.
    const waiting = new Set(record.line);
    const own = closed.line.filter((change) => !waiting.has(change));
    try {
      await this.recombine(repo, this.save(repo.id, { ...closed, line: own }), "line");
    } finally {
      const after = this.record(repo.id);
      this.save(repo.id, { ...after, line: [...after.line, ...record.line] });
    }
    return undefined;
  }

  /**
   * Close the open batch's pull request where the project lives and read it back, for Try
   * again on a merge still running (`replaceWaited`) and the captain's Stop (`control`).
   * Once it reads closed, its branch goes and `after` saves the record without it, which is
   * answered. A pull request that merged meanwhile is followed as merged, and one gone from
   * this batch's address answers `ended`; a close the host refused or did not take keeps the
   * batch and answers `still-open`.
   */
  private async closeAndReadBack(
    repo: RepoView,
    record: BatchRecord,
    after: (at: number) => BatchRecord,
  ): Promise<BatchRecord | "ended" | "still-open"> {
    const forge = this.options.forgeFor(repo);
    const open = record.open as OpenBatch;
    const number = open.number as number;
    if (!forge.pull) return "ended";
    // A refused or failed close is answered by the reading below: the pull request
    // says what became of it and of its merge.
    await forge
      .close({ number, branch: open.branch, headSha: open.head, url: open.url ?? null })
      .catch(() => {});
    const pull = await forge.pull(number);
    if (
      !this.atBatchAddress(repo, open) ||
      pull.number !== number ||
      (pull.branch && pull.branch !== open.branch)
    )
      return "ended";
    if (pull.merged) {
      if (pull.headSha === open.head) await this.finish(repo, record, forge, pull.mergedSha);
      return "ended";
    }
    if (pull.state !== "closed") return "still-open";
    await forge.deleteBranch?.(open.branch).catch(() => {});
    const saved = this.save(repo.id, after(this.options.now()));
    this.rebuilds.settleTold(saved, open.branch);
    return saved;
  }

  /** Merge at the batch's version, keeping one commit per change. */
  private async merge(
    repo: RepoView,
    followed: BatchRecord,
    forge: Forge,
    change: ForgeChange,
    checksRead: string,
  ): Promise<BatchRecord> {
    const open = followed.open as OpenBatch;
    const ways = await this.ways(repo, forge);
    // The read keeps the allowed merges on the saved record; this pass's copy carries them too.
    const record = ways ? { ...followed, ways } : followed;
    const way = ways
      ? mergeWayFor(
          ways,
          open.members.length,
          open.members.some((member) => member.fork !== undefined),
        )
      : undefined;
    // An outside pull request goes in only as a merge commit: once the project stops allowing
    // one, the combine leaves it out and its kept approval merges it alone, while the rest go on.
    if (!way && ways && !ways.merge && open.members.some((member) => member.fork !== undefined))
      return this.recombine(repo, this.save(repo.id, record), "none");
    if (!way) {
      const held = hold(record, {
        at: this.options.now(),
        head: open.head,
        reason: "merge-way",
        checks: [],
      });
      if (held.fresh) {
        this.save(repo.id, held.record);
        this.options.note(BATCH_WORDS.noWay(repo.name, this.label(repo, open)));
      }
      return held.record;
    }
    // The last look: every member is still approved at the version the batch carries.
    if (
      open.members.some(
        (member) => this.options.approved(member.taskId, member.head, repo) !== true,
      )
    )
      return this.recombine(
        repo,
        this.save(repo.id, this.withCurrentApprovals(repo, record)),
        "none",
      );
    const only = open.members.length === 1 ? (open.members[0] as BatchMember) : undefined;
    let sha: string | undefined;
    try {
      if (!this.atBatchAddress(repo, open)) return record;
      const answer = await forge.putIn(
        {
          ...change,
          title: only ? only.title : this.stories.title(open.members),
          // A squash lets the host pick the author, so its words credit every person.
          squashMessage: only
            ? withCredit(only.body, creditTrailer(only.credit, true))
            : batchList(open.members),
        },
        open.head,
        way,
      );
      if (answer?.queued) {
        // The branch's own merge queue took it: the host merges or removes it, and the passes read which.
        const { hold: _hold, ...waiting } = open;
        const next = this.save(repo.id, { ...record, open: { ...waiting, queued: open.head } });
        this.options.note(BATCH_WORDS.queued(repo.name, this.label(repo, open), forge.place));
        return next;
      }
      sha = answer?.sha;
    } catch (caught) {
      // A merge that left on a host whose merge names no version, with its
      // outcome unknown: kept, read on later passes, and never sent again.
      if (
        forge.mergeNamesNoVersion &&
        caught instanceof ForgeError &&
        !caught.beforeSend &&
        !(caught instanceof ForgeAllowanceSpent) &&
        isTransientForgeFailure(caught)
      ) {
        const { hold: _hold, ...waiting } = open;
        return this.save(repo.id, {
          ...record,
          open: {
            ...waiting,
            unconfirmed: {
              head: open.head,
              ...(caught instanceof ForgeMergeUnconfirmed && caught.mergeTask
                ? { mergeTask: caught.mergeTask }
                : {}),
            },
          },
        });
      }
      if (!(caught instanceof ForgeError) || caught.failure !== "refused") throw caught;
      // The host's verdict on the merge itself: held with its own words until the next check
      // result at this version.
      const held = hold(record, {
        at: this.options.now(),
        head: open.head,
        reason: "merge-way",
        checks: [],
        detail: caught.message,
        checksRead,
      });
      if (held.fresh) {
        this.save(repo.id, held.record);
        this.options.note(BATCH_WORDS.refused(repo.name, this.label(repo, open), caught.message));
      }
      return held.record;
    }
    return this.finish(repo, record, forge, sha, way === "squash" ? sha : undefined);
  }

  /** The batch merged: receipts, superseded pull requests, the batch branch, then the tasks. */
  private async finish(
    repo: RepoView,
    record: BatchRecord,
    forge: Forge,
    mergedSha: string | undefined,
    squashed?: string,
  ): Promise<BatchRecord> {
    const open = record.open as OpenBatch;
    if (!this.atBatchAddress(repo, open)) return record;
    const landed =
      squashed && open.members.length === 1
        ? new Map([[(open.members[0] as BatchMember).taskId, squashed]])
        : await (this.options.landed ?? landedCommits)({
            repoDir: repo.path,
            ...(repo.origin ? { remote: repo.origin } : {}),
            defaultBranch: await forge.defaultBranch(),
            members: open.members,
            ...(mergedSha ? { merged: mergedSha } : {}),
            ...(open.generated ? { generated: open.generated } : {}),
          });
    if (!this.atBatchAddress(repo, open)) return record;
    const lost = await (this.options.creditLost ?? missingCredit)({
      repoDir: repo.path,
      ...(repo.origin ? { remote: repo.origin } : {}),
      defaultBranch: await forge.defaultBranch(),
      members: open.members,
      landed,
      ...(mergedSha ? { merged: mergedSha } : {}),
    });
    if (!this.atBatchAddress(repo, open)) return record;
    const label = this.label(repo, open);
    const saved = this.save(
      repo.id,
      unfixed(
        merged(record, landed, this.options.now(), lost),
        open.members.flatMap((member) => declarationsOf(record, member)),
      ),
    );
    this.options.note(BATCH_WORDS.merged(repo.name, label, open.members.length));
    for (const member of open.members) {
      const people = lost.get(member.taskId);
      if (people?.length)
        this.options.note(
          BATCH_WORDS.creditMissing(
            repo.name,
            member.title,
            people.map((person) => person.name),
          ),
        );
    }
    for (const member of open.members) {
      // An outside pull request's commits went in as they were, so the host reads it merged.
      if (member.fork !== undefined) continue;
      if (member.number === undefined || !forge.closeWithNote) continue;
      // The change's own pull request carries commits the batch rewrote, so the host leaves it open.
      await forge
        .closeWithNote(
          { number: member.number, branch: member.branch, headSha: member.head, url: null },
          BATCH_WORDS.superseded(label, open.url ?? null),
        )
        .catch((caught: unknown) =>
          console.warn(`[batches] closing ${member.branch}'s pull request: ${String(caught)}`),
        );
    }
    await forge.deleteBranch?.(open.branch).catch(() => {});
    // A change left out of this batch whose crewmate was told to rebuild on it, and whose
    // rebuild does not stand since the batch merged without a change it was told about, reads
    // its place again: its left-out reason stands alone.
    this.options.settle([
      ...open.members.map((member) => member.taskId),
      ...this.rebuilds
        .toldOn(saved, open.branch)
        .filter(
          (taskId) =>
            !saved.leftOut.some((left) => left.taskId === taskId && rebuildStands(saved, left)),
        ),
    ]);
    return saved;
  }

  /** Every member was withdrawn: close the pull request and drop the branch. */
  private async abandon(repo: RepoView, record: BatchRecord, forge: Forge): Promise<BatchRecord> {
    const open = record.open as OpenBatch;
    if (!this.atBatchAddress(repo, open)) return record;
    if (open.number !== undefined)
      await forge.close({
        number: open.number,
        branch: open.branch,
        headSha: open.head,
        url: open.url ?? null,
      });
    await forge.deleteBranch?.(open.branch).catch(() => {});
    const saved = this.save(repo.id, abandoned(unfixed(record, []), this.options.now()));
    this.rebuilds.settleTold(saved, open.branch);
    return saved;
  }

  /**
   * Combine onto the freshly fetched default branch and push the batch
   * branch: a new batch from the whole line, or the open batch again, alone,
   * with its approved fixes (`carried`'s `fixes`), or with the line behind it.
   * A declared fix that did not join stays declared, so it joins once approved
   * or once the batch holds again.
   */
  private async recombine(
    repo: RepoView,
    record: BatchRecord,
    join: "none" | "fixes" | "line" | "retry",
    /** The batch branch's version as the host holds it now, where that is not the recorded one. */
    pushed?: string,
  ): Promise<BatchRecord> {
    const forge = this.options.forgeFor(repo);
    if (record.open && !this.atBatchAddress(repo, record.open)) return record;
    const current = this.withCurrentApprovals(repo, record);
    if (current !== record) record = this.save(repo.id, current);
    const { merged, unmergedBase, mergedBase } = this.options;
    // A change waits for its base while that task is live; once it closed, merged or not, the combine decides.
    const changes = carried(
      record,
      join === "retry" ? "fixes" : join,
      (taskId) => !this.options.live(taskId),
    );
    if (changes.length === 0) return record.open ? this.abandon(repo, record, forge) : record;
    const at = this.options.now();
    const held = heldVersions(record);
    const retry = join === "retry" ? record.open : undefined;
    const retryHead = retry ? ((await this.moved(forge, retry)) ?? retry.head) : undefined;
    const result = await (this.options.combine ?? combineChanges)({
      repoDir: repo.path,
      defaultBranch: await forge.defaultBranch(),
      ...(repo.origin ? { remote: repo.origin } : {}),
      ...(record.ways ? { mergeCommits: record.ways.merge } : {}),
      changes,
      at,
      ...(merged ? { merged } : {}),
      ...(unmergedBase ? { unmergedBase } : {}),
      ...(mergedBase ? { mergedBase } : {}),
      held,
      ...(retry && retryHead ? { excludeHeads: [retry.head, retryHead, ...held] } : {}),
      mergedWith: (taskId) =>
        record.receipts.find((entry) => entry.taskId === taskId)?.head ?? merged?.(taskId),
    });
    const branch =
      record.open?.branch ??
      (
        this.options.branchName ?? (() => `${BATCH_BRANCH_PREFIX}${randomBytes(4).toString("hex")}`)
      )();
    // A push whose record was lost moved the branch: every combine, the automatic ones
    // and Try again or a send-back alike, goes over what the host holds.
    const expected = !result.members.length
      ? null
      : (pushed ??
        retryHead ??
        (record.open ? ((await this.moved(forge, record.open)) ?? record.open.head) : null));
    // The project may have moved during any read above: nothing goes to a former address.
    if (!this.stillAt(repo)) return record;
    // The base this combine verified for a declared fix is kept before the push, which may
    // never come back: it joins the saved record alone, whose hold and version stay as they were.
    const { fixBases } = this.save(repo.id, withBases(this.record(repo.id), result));
    if (result.members.length)
      await (this.options.push ?? pushBatch)({
        repoDir: repo.path,
        branch,
        ...(repo.origin ? { remote: repo.origin } : {}),
        head: result.head,
        expected,
      });
    // Moved while the push ran: its result belongs to the former address, not the project now.
    if (!this.stillAt(repo)) return record;
    // A declared fix stays declared once it joins, until a batch merges with it or its task
    // closes. Its base is the one kept above, where the batch still said which fix it awaited.
    let next = this.save(repo.id, {
      ...combined(release(record), result, { branch, at, origin: repo.origin }),
      ...(fixBases ? { fixBases } : {}),
    });
    for (const left of result.leftOut) {
      // A clash while a batch stays open is answered now: its crewmate rebuilds on that batch.
      if (left.clash && next.open && this.options.rebuild) {
        this.rebuilds.tellRebuild(repo.id, left.change, left.reason);
        continue;
      }
      this.options.taskNote(
        left.change.taskId,
        (left.ahead ? BATCH_WORDS.leftOutAhead : BATCH_WORDS.leftOut)(left.reason),
      );
    }
    next = this.record(repo.id);
    if (result.leftOut.length)
      this.options.settle(result.leftOut.map((left) => left.change.taskId));
    if (!next.open) {
      // Nothing combined: an open batch has nothing left to carry.
      if (record.open)
        next = await this.abandon(repo, { ...next, open: { ...record.open, members: [] } }, forge);
      return next;
    }
    return this.follow(repo, next);
  }

  /**
   * The batch branch's version where the project lives when a push whose
   * record was lost moved it from the recorded one, so a combine pushes over
   * what the host holds instead of failing its lease on every pass; undefined
   * when it is where the record says.
   */
  private async moved(forge: Forge, open: OpenBatch): Promise<string | undefined> {
    const pushed = await this.pushedHead(forge, open.branch);
    return pushed === open.head ? undefined : pushed;
  }

  /**
   * The project's own checks pushed one commit on top of the batch that
   * changes only files the project marks generated (`generatedOnTop`): the
   * app writes it again on the batch's version and pushes it over theirs,
   * so the host starts every check on it, as a push by the checks cannot,
   * and it stands as the batch's version. Taken once per combine, and never
   * on a held batch; undefined when `pushed` is no such commit.
   */
  private async takeGenerated(
    repo: RepoView,
    record: BatchRecord,
    pushed: string,
  ): Promise<BatchRecord | undefined> {
    const open = record.open as OpenBatch;
    if (open.generated !== undefined || open.hold) return undefined;
    const written = await this.writeGenerated(repo, open.branch, open.head, pushed);
    if (written === null) return record;
    if (!written) return undefined;
    const { passed: _passed, ...kept } = open;
    return this.save(repo.id, { ...record, open: { ...kept, head: written, generated: written } });
  }

  /**
   * The generated commit `pushed` written again on `head` and pushed over it to `branch`
   * (`takeGenerated`, and the early run's in `followTrial`); undefined when `pushed` is no
   * such commit, null when the project moved meanwhile, so nothing goes to a former address.
   */
  private async writeGenerated(
    repo: RepoView,
    branch: string,
    head: string,
    pushed: string,
  ): Promise<string | null | undefined> {
    const written = await (this.options.generated ?? generatedOnTop)({
      repoDir: repo.path,
      branch,
      head,
      pushed,
      at: this.options.now(),
      ...(repo.origin ? { remote: repo.origin } : {}),
    });
    if (!written) return undefined;
    if (!this.stillAt(repo)) return null;
    await (this.options.push ?? pushBatch)({
      repoDir: repo.path,
      branch,
      ...(repo.origin ? { remote: repo.origin } : {}),
      head: written,
      expected: pushed,
    });
    return this.stillAt(repo) ? written : null;
  }

  /** The batch branch's version where the project lives; undefined when it is not there. */
  private async pushedHead(forge: Forge, branch: string): Promise<string | undefined> {
    if (!forge.branchHead) return undefined;
    try {
      return await forge.branchHead(branch);
    } catch (caught) {
      // The host's refusal is its answer for a branch that is gone.
      if (caught instanceof ForgeError && caught.failure === "refused") return undefined;
      throw caught;
    }
  }

  /** The merges the project allows, read now within a pass and kept for Settings. */
  private async ways(repo: RepoView, forge: Forge): Promise<MergeWays | undefined> {
    if (!forge.mergeWays) return undefined;
    const ways = await forge.mergeWays();
    const record = this.record(repo.id);
    if (JSON.stringify(record.ways) !== JSON.stringify(ways))
      this.save(repo.id, { ...record, ways });
    return ways;
  }

  /** Read a project's allowed merges where it lives and keep them, for the choice in Settings. */
  async readWays(repoId: string): Promise<MergeWays | undefined> {
    const repo = this.options.repos.get(repoId);
    const forge = repo ? this.options.forgeFor(repo) : undefined;
    if (!forge?.mergeWays) return undefined;
    const ways = await forge.mergeWays();
    await this.write(repoId, (record) =>
      JSON.stringify(record.ways) === JSON.stringify(ways) ? record : { ...record, ways },
    );
    return ways;
  }

  /**
   * Refuses the choice of batched pull requests for a project that allows
   * only squash merges, with its reason: a batch keeps one commit for each
   * change. A project whose merges cannot be read is not refused here.
   */
  async refuseSquashOnly(repoId: string): Promise<void> {
    const ways = await this.readWays(repoId).catch(() => undefined);
    if (ways && !keepsCommits(ways)) throw new Error(SQUASH_ONLY_WORDS);
  }

  /** A fresh hold of failed checks: its one change's own crewmate, or the first mate once. */
  private heldNow(repo: RepoView, record: BatchRecord): void {
    const open = record.open as OpenBatch;
    this.options.note(BATCH_WORDS.held(repo.name, this.label(repo, open), open.hold?.checks ?? []));
    if (open.members.length === 1) this.options.settle([(open.members[0] as BatchMember).taskId]);
    else
      this.options.held({
        repo,
        batch: open,
        sentBack: (record.sentBack ?? []).filter((entry) =>
          open.members.some((member) => member.taskId === entry.taskId),
        ),
      });
  }

  private label(repo: RepoView, open: OpenBatch): string {
    const forge = this.options.forgeFor(repo);
    return open.number === undefined
      ? "a batch"
      : forge.label({ number: open.number, branch: open.branch, headSha: open.head, url: null });
  }

  private save(repoId: string, record: BatchRecord): BatchRecord {
    // A batch that ended takes its checks reading with it.
    if (!record.open && this.readings.delete(repoId)) this.options.checksRead?.(repoId);
    this.options.repos.recordBatch(repoId, record);
    return record;
  }
}
