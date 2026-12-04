/**
 * How the crew takes in work as `TaskIntake` does it
 * (docs/task-graph.md): an unknown project refused loudly, planned work,
 * parents and their children, cycles and drops, follow-ups and the settle
 * facts a card carries, and the model a task record names.
 * Each case drives a real CrewSupervisor through the crew harness
 * (tests/helpers/crewHarness.ts) and reads what it answers, the cards and the record.
 */

import {
  MERGE_CLOSES_MARK,
  MERGE_CLOSES_WORDS,
  SETTLE_FACT_VALUE_CLASS,
  SETTLE_FACTS_OPEN,
} from "@shared/cards";
import { softHoldWords } from "@shared/holds";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { DROP_REVIEW_STALE, dropReviewKeys, NO_LONGER_WANTED } from "@shared/recordDrop";
import {
  changeLinesShortWords,
  changeLinesWords,
  DEFAULT_WORKSPACE_WORD,
  RIGOR_REFERENCE_WORD,
  RIGOR_WORDS,
} from "@shared/vocabulary";
import { describe, expect, it, vi } from "vitest";
import {
  completionBody,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  SETTLE_DISCARD,
  SETTLE_MERGE,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { deferred } from "../../../tests/helpers/deferred";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { CrewMachines } from "../placed/crewMachines";
import { legacyStateOf } from "../tasks/seedTask";
import { taskFeedLine } from "../tasks/taskFeed";
import { queryTasks } from "../tasks/taskQuery";
import { QUIT_SETTLE_MS } from "./crewRuntime";
import type { CrewmateSpec } from "./crewSession";
import { FOLLOWUP_PROVENANCE_OPENING } from "./intentBrief";
import { FOLLOWUP_WORDS } from "./settleCardFacts";
import { discardedText } from "./settleWords";

fakeCrewTimersEachTest();

describe("CrewSupervisor", () => {
  it("rejects an unknown repo id loudly instead of defaulting", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor } = setup(crewmate);
    await expect(
      supervisor.intake.commission({ title: "x", intent: intentOf("do x"), repoId: "nope" }),
    ).rejects.toThrow(/Unknown repo_id/);
  });
});

describe("the task graph (task-system P2)", () => {
  it("plans work without starting it; when-ready dispatches on the sweep, on-request never does", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, events, sessions } = setup(crewmate);
    const planned = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Write the ADR",
      intent: intentOf("write it"),
    });
    expect(planned).toMatchObject({ status: "open", startPolicy: "on-request", key: "SCR-1" });
    expect(events.at(-2)).toMatchObject({
      type: "firstmate_note",
      // INF-2715 (folding INF-2601): filed work says it waits in the backlog.
      text: 'Planned "Write the ADR" (SCR-1) - waits in the backlog.',
    });
    expect(
      supervisor.facts.crewStatus().find((entry) => entry.taskId === planned.id),
    ).toMatchObject({
      status: "queued",
      gate: queryTasks(tasks, { key: planned.id }, () => undefined).rows[0]?.waiting,
    });
    await supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(sessions.open).not.toHaveBeenCalled();

    const step = supervisor.intake.plan({
      title: "Implement the ADR",
      intent: intentOf("implement it"),
      blockedBy: ["scr-1"],
      startPolicy: "when-ready",
      priority: 1,
    });
    expect(tasks.graph.blockers(step.id).map((r) => r.id)).toEqual([planned.id]);
    // Queued work starts with its moment, never "filed" (INF-2715).
    expect(events.at(-2)).toMatchObject({
      type: "firstmate_note",
      text: 'Planned "Implement the ADR" (SCR-2) - starts when SCR-1 finishes.',
    });
    await supervisor.watch.sweepGates(Date.now());
    expect(sessions.open).not.toHaveBeenCalled();
    tasks.close(planned.id, { status: "done", reason: "landed", actor: "host" });
    await supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(sessions.open).toHaveBeenCalledTimes(1);
    expect(legacyStateOf(tasks.get(step.id))).toBe("running");
  });

  it("starts filed work by default, in filing order, and holds only on an explicit on-request or a captain gate", async () => {
    const { supervisor, tasks, sessions } = setup(fakeCrewmate());
    const first = supervisor.intake.plan({ title: "First", intent: intentOf("one") });
    const second = supervisor.intake.plan({ title: "Second", intent: intentOf("two") });
    const held = supervisor.intake.plan({
      title: "Held",
      intent: intentOf("three"),
      startPolicy: "on-request",
    });
    const gated = supervisor.intake.plan({
      title: "Gated",
      intent: intentOf("four"),
      gate: { kind: "captain", ref: "card-x" },
    });
    expect(tasks.get(first.id)?.startPolicy).toBe("when-ready");
    expect(tasks.graph.listReady().map((record) => record.id)).toEqual([first.id, second.id]);
    await supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(tasks.get(first.id)?.status).toBe("active");
    expect(tasks.get(second.id)?.status).toBe("active");
    expect(sessions.open).toHaveBeenCalledTimes(2);
    expect(tasks.get(held.id)).toMatchObject({ status: "open", startPolicy: "on-request" });
    expect(tasks.get(gated.id)).toMatchObject({ status: "open" });
    expect(tasks.get(gated.id)?.gate).toMatchObject({ kind: "captain" });
  });

  it("ends the quit after a running ready sweep, which starts nothing more (INF-1440)", async () => {
    // INF-1440: the account evaluation closed its database once the quit
    // returned, while a ready sweep it had not waited for still wrote to it.
    const classified = deferred<{ kind: "implement"; source: string; version: string }>();
    const { supervisor, tasks, sessions } = setup(fakeCrewmate(), {
      classifier: { classify: () => classified.promise },
    });
    const first = supervisor.intake.plan({
      title: "Correct the queue guidance",
      intent: intentOf("correct the queue guidance"),
      startPolicy: "when-ready",
      priority: 1,
    });
    const second = supervisor.intake.plan({
      title: "Restore the authorization limit",
      intent: intentOf("restore the authorization limit"),
      startPolicy: "when-ready",
    });
    const ended: string[] = [];
    // Waits on the first row's classification.
    const sweeping = supervisor.watch.sweepGates(Date.now()).then(() => ended.push("sweep"));
    const quitting = supervisor.disposeAll().then(() => ended.push("quit"));
    await tick();
    expect(ended).toEqual([]);
    classified.resolve({ kind: "implement", source: "classifier:test", version: "kc1" });
    await Promise.all([sweeping, quitting]);
    expect(ended).toEqual(["sweep", "quit"]);
    await supervisor.watch.sweepGates(Date.now());
    expect(sessions.open).not.toHaveBeenCalled();
    expect(tasks.get(first.id)?.status).toBe("open");
    expect(tasks.get(second.id)?.status).toBe("open");
  });

  // Intent: INF-4461, main's failing check - docs/task-graph.md, "A start
  // the quit stops part way, whoever began it ... did not fail". The queue's
  // own start, as the ready sweep or a computer's new sign-in begins it, can
  // fail only once the quit returned and the host closed its database, as a
  // computer that is stopping does; it must not read that database for a
  // failure, which reached nobody and made an unheard rejection.
  it.each([
    ["before its claim, while it is classified", "classify"],
    ["after its claim, while its crewmate opens", "open"],
  ] as const)(
    "lets a queued task's own start a quit stopped %s end quietly once the database closed",
    async (_when, where) => {
      const reached = deferred<void>();
      const held = deferred<void>();
      const stopping = async (): Promise<never> => {
        reached.resolve();
        await held.promise;
        throw new Error("This computer is stopping.");
      };
      const { supervisor, tasks, sessions, db } = setup(fakeCrewmate(), {
        ...(where === "classify" ? { classifier: { classify: stopping } } : {}),
      });
      if (where === "open") vi.mocked(sessions.open).mockImplementationOnce(stopping);
      const task = supervisor.intake.plan({
        title: "Correct the queue guidance",
        intent: intentOf("correct the queue guidance"),
        startPolicy: "when-ready",
      });
      const starting = supervisor.starts.dispatchQueuedTask(task.id);
      await reached.promise;
      expect(tasks.get(task.id)?.status).toBe(where === "open" ? "active" : "open");
      // The quit waits its bound for the sweep that waits on this start,
      // then returns, and the host closes the database.
      const quitting = supervisor.disposeAll();
      await vi.advanceTimersByTimeAsync(QUIT_SETTLE_MS);
      await quitting;
      db.close();
      held.resolve();
      await expect(starting).resolves.toBeUndefined();
    },
  );

  it("spawns under a parent and behind blockers, resolving keys", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, sessions } = setup(crewmate);
    const parent = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Epic",
      intent: intentOf("the whole thing"),
    });
    const first = await supervisor.intake.commission({
      title: "Step one",
      intent: intentOf("one"),
      parent: parent.key,
    });
    await tick();
    expect(tasks.get(first.taskId)).toMatchObject({ parentId: parent.id, status: "active" });
    const second = await supervisor.intake.commission({
      title: "Step two",
      intent: intentOf("two"),
      parent: parent.id,
      blockedBy: [first.taskId],
      priority: 0,
    });
    expect(second.crewmate).toBe("queued");
    expect(tasks.get(second.taskId)).toMatchObject({
      parentId: parent.id,
      status: "open",
      priority: 0,
      startPolicy: "when-ready",
    });
    expect(sessions.open).toHaveBeenCalledTimes(1);
    await expect(
      supervisor.intake.commission({ title: "x", intent: intentOf("y"), parent: "NOPE-9" }),
    ).rejects.toThrow(/Unknown task "NOPE-9" in parent/);
  });

  it("refuses a cycle as tool text and lifts a dead wait when its edge is removed", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, cards, ops } = setup(crewmate);
    const a = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "A",
      intent: intentOf("a"),
    });
    const b = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "B",
      intent: intentOf("b"),
      blockedBy: [a.id],
    });
    expect(supervisor.intake.linkTasks(b.key, a.key, "blocks")).toMatch(/would close a cycle/);
    expect(tasks.graph.blockers(a.id)).toEqual([]);
    expect(supervisor.intake.linkTasks(a.key, b.key, "blocks")).toBe(
      "SCR-1 blocks SCR-2 (SCR-2 waits until SCR-1 closes) was already recorded.",
    );
    expect(supervisor.intake.linkTasks(a.key, b.key, "related")).toBe(
      "Recorded: SCR-1 is related to SCR-2.",
    );

    // A drops: B's wait is dead, so one wake, no card and no hold.
    tasks.close(a.id, { status: "dropped", reason: "cancelled", actor: "host" });
    await supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(cards()).toEqual([]);
    expect(ops.filter((line) => line.includes("can never end"))).toHaveLength(1);
    expect(tasks.get(b.id)?.gate).toBeNull();
    // Removing the dead edge is the way out the wake named.
    expect(supervisor.intake.unlinkTasks(a.key, b.key, "blocks")).toBe(
      "Removed: SCR-1 blocks SCR-2 (SCR-2 waits until SCR-1 closes).",
    );
    await tick();
    expect(tasks.get(b.id)?.gate).toBeNull();
    expect(tasks.graph.blockers(b.id)).toEqual([]);
    expect(supervisor.intake.unlinkTasks(a.key, b.key, "blocks")).toMatch(/^No such link/);
  });

  // INF-4517 piece 3, done item 1: the at-approval mark sits on one of the part's own waits.
  it("files a part that starts at its prerequisite's approval, and refuses a mark on another task", () => {
    const { supervisor, tasks } = setup(fakeCrewmate());
    const a = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "A",
      intent: intentOf("a"),
    });
    const other = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Other",
      intent: intentOf("o"),
    });
    expect(() =>
      supervisor.intake.plan({
        startPolicy: "on-request",
        title: "B",
        intent: intentOf("b"),
        blockedBy: [a.id],
        shape: { start_at_approval: other.key },
      }),
    ).toThrow(/start_at_approval names SCR-2, which is not one of this task's blocked_by/);
    expect(tasks.list().map((record) => record.title)).toEqual(["A", "Other"]);
    const b = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "B",
      intent: intentOf("b"),
      blockedBy: [a.id],
      shape: { start_at_approval: a.key },
    });
    expect(tasks.get(b.id)?.shape?.start_at_approval).toBe(a.key);
  });

  it("drops a parent only with confirm, cascading its open children as superseded", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, events } = setup(crewmate);
    const parent = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Epic",
      intent: intentOf("all"),
    });
    const child = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Part",
      intent: intentOf("part"),
      parent: parent.id,
    });
    expect(supervisor.intake.dropTask(parent.key, { reason: "changed course" })).toBe(
      'Cannot close SCR-1 while its child is still open: SCR-2 "Part". Start it so it can close, drop it as superseded, or settle SCR-1 keeping it planned.',
    );
    expect(tasks.get(parent.id)?.status).toBe("open");
    expect(
      supervisor.intake.dropTask(parent.key, { reason: "changed course", confirm: true }),
    ).toBe('Dropped SCR-1 "Epic" and SCR-2 as superseded.');
    expect(tasks.get(child.id)).toMatchObject({ status: "dropped", closedReason: "superseded" });
    expect(tasks.get(parent.id)).toMatchObject({ status: "dropped", closedReason: "cancelled" });
    expect(events.at(-2)).toMatchObject({
      type: "firstmate_note",
      text: 'Dropped "Epic" (SCR-1) and 1 child under it - changed course.',
    });
    const running = await supervisor.intake.commission({ title: "Live", intent: intentOf("live") });
    await tick();
    expect(supervisor.intake.dropTask(running.taskId, { reason: "nah" })).toMatch(
      /a crewmate holds it. Use settle_task/,
    );
    const container = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Holder",
      intent: intentOf("hold"),
    });
    tasks.setParent(running.taskId, container.id, "firstmate");
    expect(supervisor.intake.dropTask(container.id, { reason: "nah", confirm: true })).toMatch(
      /its child has started .*Settle them first/,
    );
  });

  it("drops never-started charted work for the captain, keeps its open parts planned, and refuses a start", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, cards, cardStore, ops } = setup(crewmate);
    const planned = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Write the ADR",
      intent: intentOf("write it"),
    });
    const waiter = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Follow on",
      intent: intentOf("after"),
    });
    supervisor.intake.linkTasks(planned.key, waiter.key, "blocks");
    const cardId = supervisor.addFirstmateCard({
      title: "Still open",
      body: "<p>Which way?</p>",
      taskId: planned.id,
      actions: [{ id: "go", label: "Go" }],
    });
    await tick();
    const review = dropReviewKeys(tasks.dropEffects(planned.id));
    expect(review.waiting).toEqual([waiter.key]);

    expect(supervisor.hostOps.runTaskOp(planned.id, "drop-task", { ...review, waiting: [] })).toBe(
      DROP_REVIEW_STALE,
    );
    expect(tasks.get(planned.id)?.status).toBe("open");
    expect(cards().some((card) => card.id === cardId)).toBe(true);

    expect(supervisor.hostOps.runTaskOp(planned.id, "drop-task", review)).toBeUndefined();
    await tick();
    expect(tasks.get(planned.id)).toMatchObject({
      status: "dropped",
      closedReason: "cancelled",
    });
    expect(tasks.timeline(planned.id).at(-1)).toMatchObject({
      actor: "captain",
      text: `dropped - ${NO_LONGER_WANTED}`,
    });
    expect(tasks.get(waiter.id)?.status).toBe("open");
    expect(tasks.graph.blockers(waiter.id).map((row) => row.id)).toEqual([planned.id]);
    expect(cards().some((card) => card.id === cardId)).toBe(false);
    expect(cardStore.chosenAction(cardId)).toBe("obsolete");
    expect(tasks.timeline(planned.id).some((event) => event.kind === "card_resolved")).toBe(false);
    expect(supervisor.hostOps.runTaskOp(planned.id, "drop-task", review)).toMatch(
      /not unstarted work/,
    );

    await supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(ops.some((line) => line.includes("can never end"))).toBe(true);

    const parent = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Epic",
      intent: intentOf("all"),
    });
    const part = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Part",
      intent: intentOf("part"),
      parent: parent.id,
    });
    // The one drop (INF-3169's piece 4, the captain's pick "Also fold the
    // three into one drop"): the parent drops and its open part stays planned.
    expect(
      supervisor.hostOps.runTaskOp(
        parent.id,
        "drop-task",
        dropReviewKeys(tasks.dropEffects(parent.id)),
      ),
    ).toBeUndefined();
    expect(tasks.get(parent.id)).toMatchObject({ status: "dropped", closedReason: "cancelled" });
    expect(tasks.get(part.id)?.status).toBe("open");

    const racing = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Race",
      intent: intentOf("race"),
    });
    supervisor.hostOps.runTaskOp(racing.id, "start-task");
    expect(
      supervisor.hostOps.runTaskOp(
        racing.id,
        "drop-task",
        dropReviewKeys(tasks.dropEffects(racing.id)),
      ),
    ).toMatch(/just started/);
    expect(tasks.get(racing.id)?.status).toBe("open");
  });

  it("a parent cannot be settled while a child is open", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks } = setup(crewmate);
    const parent = await supervisor.intake.commission({ title: "Parent", intent: intentOf("p") });
    await tick();
    supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Child",
      intent: intentOf("c"),
      parent: parent.taskId,
    });
    crewmate.finishPrompt();
    await tick();
    expect(await supervisor.settling.settle.settleTask(parent.taskId, "discard")).toMatch(
      /^Cannot close SCR-1 while its child is still open: SCR-2 "Child"/,
    );
    expect(await supervisor.settling.settle.settleTask(parent.taskId, "land")).toMatch(
      /^Cannot merge: Cannot close/,
    );
    expect(tasks.get(parent.taskId)?.status).toBe("active");
  });

  it("lands the work the captain asked for even with follow-ups filed under way", async () => {
    // The regression (captain, 2026-09-14): "i asked for the keychain thing
    // to be fixed, and all these sub task blockers were auto filed - i don't
    // even know they existed. and they automatically blocked what i asked
    // from landing." Filing is not choosing; only blocks_me holds a merge.
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, specs } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
    });
    await tick();
    const spec = specs[0] as CrewmateSpec;
    for (const title of ["Flaky meter test", "Stale keychain docs", "Untyped helper"]) {
      spec.onFollowup?.({ title, goal: "g", why: "w" });
    }
    crewmate.finishPrompt();
    await tick();
    expect(tasks.graph.discoveredFrom(taskId)).toHaveLength(3);
    expect(await supervisor.settling.settle.settleTask(taskId, "land", undefined, "captain")).toBe(
      'Merged "Fix the keychain prompt" into main.',
    );
    expect(tasks.get(taskId)).toMatchObject({ status: "done", closedReason: "landed" });
    // The follow-ups outlive their origin as work of their own (they start
    // by themselves), still traceable to where they were found.
    expect(tasks.byKey("SCR-2")).toMatchObject({ status: "active", parentId: null });
    expect(tasks.graph.discoveredOrigins(tasks.byKey("SCR-2")?.id ?? "").map((r) => r.id)).toEqual([
      taskId,
    ]);
  });

  it("a recorded wait holds the merge until the work it names closes", async () => {
    // INF-3167, the captain's choice A: a wait the first mate records holds
    // the start, draws the arrow and holds the merge like a blocks_me
    // filing; the waited-on task's close, or dropping it, clears the way.
    // (INF-416 piece E had landTask merge past it.)
    const crewmate = fakeCrewmate();
    const { supervisor, tasks } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
    });
    await tick();
    const waiter = supervisor.intake.plan({
      title: "Wait for the fixture",
      intent: intentOf("the fixture"),
      startPolicy: "on-request",
    });
    expect(
      supervisor.intake.linkTasks(
        waiter.key ?? waiter.id,
        tasks.get(taskId)?.key ?? taskId,
        "blocks",
      ),
    ).toMatch(/^Recorded:/);
    expect(tasks.graph.blockers(taskId).map((row) => row.id)).toEqual([waiter.id]);
    expect(tasks.graph.linksTo(taskId).find((link) => link.type === "blocks")?.holdsMerge).toBe(
      false,
    );
    crewmate.finishPrompt();
    await tick();
    expect(await supervisor.settling.settle.settleTask(taskId, "land", undefined, "captain")).toBe(
      `Cannot merge: Cannot close SCR-1 while it waits on: ${waiter.key} "Wait for the fixture". The wait ends when that task closes: merge it, close it with settle_task done, why answered, when it is a step whose report was all SCR-1 needed, or drop it if the work is not wanted; remove the wait with link_tasks remove only when it names the wrong task. ${softHoldWords("waits", "firstmate")}`,
    );
    expect(tasks.get(taskId)).toMatchObject({ status: "active" });
    expect(supervisor.intake.dropTask(waiter.key ?? waiter.id, { reason: "not needed" })).toMatch(
      /^Dropped/,
    );
    await tick();
    crewmate.finishPrompt();
    await tick();
    expect(await supervisor.settling.settle.settleTask(taskId, "land", undefined, "captain")).toBe(
      'Merged "Fix the keychain prompt" into main.',
    );
    expect(tasks.get(taskId)).toMatchObject({ status: "done", closedReason: "landed" });
  });

  it("a blocks_me follow-up does hold the merge, and says which task and how to clear it", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, specs } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
    });
    await tick();
    const spec = specs[0] as CrewmateSpec;
    spec.onFollowup?.({ title: "Rotate the signing key", goal: "g", why: "w", blocksMe: true });
    crewmate.finishPrompt();
    await tick();
    expect(await supervisor.settling.settle.settleTask(taskId, "land", undefined, "captain")).toBe(
      `Cannot merge: Cannot close SCR-1 while it waits on: SCR-2 "Rotate the signing key". The wait ends when that task closes: merge it, close it with settle_task done, why answered, when it is a step whose report was all SCR-1 needed, or drop it if the work is not wanted; remove the wait with link_tasks remove only when it names the wrong task. ${softHoldWords("waits", "firstmate")}`,
    );
    expect(tasks.get(taskId)?.status).toBe("active");
    // Dropping the blocker is one of the ways out the refusal names: work
    // that is not happening cannot hold a merge hostage. The crewmate that
    // waited on it hears so (FI3-250), and its turn ends before the merge.
    expect(supervisor.intake.dropTask("SCR-2", { reason: "handled upstream" })).toMatch(/^Dropped/);
    await tick();
    expect(crewmate.promptCalls.at(-1)).toBe(
      'SCR-2 "Rotate the signing key", which your task could not merge before, was dropped and no longer holds it. Carry on from where you stopped.',
    );
    crewmate.finishPrompt();
    await tick();
    expect(
      await supervisor.settling.settle.settleTask(taskId, "land", undefined, "captain"),
    ).toContain("into main.");
  });

  it("a wait never forbids a discard - only containment does", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, specs } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
    });
    await tick();
    (specs[0] as CrewmateSpec).onFollowup?.({
      title: "Rotate the signing key",
      goal: "g",
      why: "w",
      blocksMe: true,
    });
    crewmate.finishPrompt();
    await tick();
    expect(await supervisor.settling.settle.settleTask(taskId, "discard")).toBe(discardedText());
    expect(tasks.get(taskId)).toMatchObject({ status: "dropped", closedReason: "discarded" });
  });

  it("a settle card names the follow-ups filed under its task", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, specs, cards, tasks } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
    });
    await tick();
    const spec = specs[0] as CrewmateSpec;
    spec.onFollowup?.({ title: "Flaky meter test", goal: "g", why: "w" });
    spec.onFollowup?.({ title: "Rotate the signing key", goal: "g", why: "w", blocksMe: true });
    spec.onFollowup?.({ title: "Continue: show it in Settings", goal: "g", why: "w" });
    spec.onFollowup?.({ title: "Retry the upload later", goal: "g", why: "w" });
    const filed = (prefix: string) =>
      tasks.graph.discoveredFrom(taskId).find((t) => t.title.startsWith(prefix))?.id ?? "";
    tasks.graph.link(taskId, filed("Continue"), "blocks", "host");
    // Held on request, the one row that rests in the backlog: every other follow-up starts.
    tasks.updateFields(filed("Flaky"), { startPolicy: "on-request" }, "host");
    // Queued by its start policy, held so nothing starts it during the test.
    tasks.placement.setGate(filed("Retry"), { kind: "at-time", until: Date.now() + 60_000 });
    tasks.updateFields(filed("Retry"), { startPolicy: "when-ready" }, "host");
    crewmate.finishPrompt();
    await tick();
    supervisor.addFirstmateCard({
      requiredActions: [],
      taskId,
      title: "Settle",
      body: "<p>Pick the course to take.</p><p>Both keep the crew on schedule.</p>",
      actions: [{ id: "land", label: "Land locally", default: true, effect: SETTLE_MERGE }],
    });
    await tick();
    const body = cards().find((card) => card.taskId === taskId && card.actions.length > 0)?.body;
    expect(body).toContain("Filed while working on this");
    const rows = [...(body ?? "").matchAll(/data-followup="(\w+)"[^>]*><span[^>]*>([^<]*)</g)];
    // Must close first leads, whatever the filing order.
    // Then the Tasks panel's own words: queued before backlog.
    expect(rows.map((row) => [row[1], row[2]])).toEqual([
      ["hold", "SCR-3"],
      ["after", "SCR-4"],
      ["queued", "SCR-5"],
      ["backlog", "SCR-2"],
    ]);
    expect(body).toContain("Flaky meter test");
    expect(body).toContain(FOLLOWUP_WORDS.hold.word);
    // A card with no settle action says nothing: this is a landing decision.
    supervisor.addFirstmateCard({
      taskId,
      title: "Something else",
      body: "<p>Pick the course to take.</p><p>Both keep the crew on schedule.</p>",
      actions: [{ id: "keep-going", label: "Keep going", default: true }],
    });
    await tick();
    expect(cards().find((card) => card.title === "Something else")?.body).not.toContain(
      "Filed while working on this",
    );
  });

  it("a settle card reads a filed wait the captain's words passed as free, as the close gate does", async () => {
    // INF-3203: the row reads the wait the way the close gate, the board's
    // flag and Blocked by do, so once the captain's recorded override passes
    // it, the card stops saying the follow-up must close before this merge.
    const crewmate = fakeCrewmate();
    const { supervisor, specs, cards, tasks } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
    });
    await tick();
    (specs[0] as CrewmateSpec).onFollowup?.({
      title: "Rotate the signing key",
      goal: "g",
      why: "w",
      blocksMe: true,
    });
    // Held on request, so the row reads as the backlog once the wait is passed.
    const key = tasks.graph.discoveredFrom(taskId)[0]?.id ?? "";
    tasks.updateFields(key, { startPolicy: "on-request" }, "host");
    crewmate.finishPrompt();
    await tick();
    const offer = async () => {
      supervisor.addFirstmateCard({
        id: "settle",
        requiredActions: [],
        taskId,
        title: "Settle",
        body: "<p>Pick the course to take.</p><p>Both keep the crew on schedule.</p>",
        actions: [{ id: "land", label: "Land locally", default: true, effect: SETTLE_MERGE }],
      });
      await tick();
      const body =
        cards().find((card) => card.taskId === taskId && card.actions.length > 0)?.body ?? "";
      return [...body.matchAll(/data-followup="(\w+)"/g)].map((row) => row[1]);
    };
    expect(await offer()).toEqual(["hold"]);
    expect(tasks.graph.blockerRefusal(taskId)).toBeDefined();
    seedDelivery(tasks, taskId, {
      override: { words: "merge it, the key can wait", holds: ["waits"], until: "task", at: 1 },
    });
    expect(tasks.graph.blockerRefusal(taskId)).toBeUndefined();
    expect(await offer()).toEqual(["backlog"]);
  });

  it("appends the settle facts to any card carrying a settle effect (v2.0, ruling D4)", async () => {
    // The Sep 15 completion cards led with the repo, PR and CI state and
    // were refused for it; those facts are the host's to render now, from
    // the task record, so the body cannot contradict them.
    const crewmate = fakeCrewmate();
    const { supervisor, specs, cards } = setup(crewmate);
    await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
      shape: { rigor_ask: "quick" },
    });
    await tick();
    // INF-2744: autonomy off, so the merge card stays up with its buttons
    // instead of the app merging from it as it goes up.
    vi.spyOn(supervisor.facts, "taskAutonomy").mockReturnValue(false);
    (specs[0] as CrewmateSpec).onCard?.({
      requiredActions: [],
      title: "The keychain prompt is fixed",
      body: completionBody(
        "<p>The prompt no longer fires on every rebuild.</p><ul><li>Verified on a packaged build.</li></ul>",
      ),
      actions: [
        { id: "merge", label: "Land locally", default: true, effect: SETTLE_MERGE },
        { id: "discard", label: "Discard", danger: true, effect: SETTLE_DISCARD },
      ],
    });
    await tick();
    const completion = cards().find((card) => card.title === "The keychain prompt is fixed");
    expect(completion?.body).toBe(
      completionBody(
        "<p>The prompt no longer fires on every rebuild.</p><ul><li>Verified on a packaged build.</li></ul>",
      ) +
        SETTLE_FACTS_OPEN +
        // The status line (INF-3709's plan): a task with no checks has no
        // state, so the line holds only the reference - the project, and
        // the rigor level because it is not Default.
        `<p class="inf-foot-line"><span class="inf-foot-ref"><span data-fact="project"><span class="${SETTLE_FACT_VALUE_CLASS}">${DEFAULT_WORKSPACE_WORD}</span></span>` +
        `<span data-fact="care"><span class="${SETTLE_FACT_VALUE_CLASS}">${RIGOR_WORDS.quick}</span> ${RIGOR_REFERENCE_WORD}</span></span></p>` +
        // The app's line says the merge closes the task (INF-2490).
        `<p class="inf-merge-closes" ${MERGE_CLOSES_MARK}>${MERGE_CLOSES_WORDS.closes}</p>` +
        "</div>",
    );
    (specs[0] as CrewmateSpec).onCard?.({
      title: "Two ways to silence it",
      body: "<p>Pick the course to take.</p><ul><li>Both work.</li></ul>",
      actions: [
        { id: "cache", label: "Cache the grant", default: true },
        { id: "sign", label: "Sign with a stable identity" },
      ],
    });
    await tick();
    expect(cards().find((card) => card.title === "Two ways to silence it")?.body).not.toContain(
      "inf-facts",
    );
  });

  it.each([false, true])(
    "shows version-bound measured lines, never unread zero counts (remote=%s, INF-820, INF-1235)",
    async (remote) => {
      // INF-820, the captain's words: "add line added/deleted stats to merge
      // completion card". The host reads the counts from git (the git side is
      // workspaceService.test.ts's); this owns what the strip shows of them.
      const revision = vi.fn(async (_device: string, _task: string, head?: string) => ({
        headSha: head ?? "1".repeat(40),
        changedFiles: ["src/meter.ts"],
        ...(head === "1".repeat(40)
          ? { changeLines: { base: "0".repeat(40), added: 128, deleted: 42 } }
          : head === "2".repeat(40)
            ? { changeLines: { base: "0".repeat(40), added: 1204, deleted: 7 } }
            : {}),
      }));
      const { supervisor, specs, cards, tasks, workspace } = setup(fakeCrewmate(), {
        machines: {
          revision,
          computers: () => [],
          placeOf: () => ({ where: "on Studio Mac", name: "Studio Mac" }),
        } as unknown as CrewMachines,
      });
      const base = "0".repeat(40);
      const first = "1".repeat(40);
      const revised = "2".repeat(40);
      vi.mocked(workspace.changeLines).mockImplementation(async (_dir, head) =>
        head === first
          ? { base, added: 128, deleted: 42 }
          : head === revised
            ? { base, added: 1204, deleted: 7 }
            : null,
      );
      const { taskId } = await supervisor.intake.commission({
        title: "Fix the meter",
        intent: intentOf("Fix the meter."),
        shape: { rigor_ask: "quick" },
      });
      await tick();
      // INF-2744: autonomy off, so the merge card stays up with its buttons
      // instead of the app merging from it as it goes up.
      vi.spyOn(supervisor.facts, "taskAutonomy").mockReturnValue(false);
      const lines = () =>
        cards()
          .find((card) => card.taskId === taskId && card.actions.length > 0)
          ?.body.match(/<span data-fact="lines"[^>]*>[\s\S]*?<\/span><\/span>/)?.[0];
      const emit = () =>
        (specs[0] as CrewmateSpec).onCard?.({
          requiredActions: [],
          id: "done",
          title: "The meter is fixed",
          body: completionBody("<p>The meter reads on time.</p><ul><li>Checked by hand.</li></ul>"),
          actions: [
            { id: "merge", label: "Land locally", default: true, effect: SETTLE_MERGE },
            { id: "discard", label: "Discard", danger: true, effect: SETTLE_DISCARD },
          ],
        });

      // INF-1235: remote work uses the computer's host reading, never the home branch.
      if (remote) tasks.placement.setDevice(taskId, "computer");
      // The offered version cannot be read here: no cell, never a zero.
      seedDelivery(tasks, taskId, { headSha: "9".repeat(40), ci: "green", ciAt: Date.now() });
      emit();
      await tick();
      if (remote) {
        // A task with no earlier part's approved version reads from the default branch.
        expect(revision).toHaveBeenCalledWith("computer", taskId, "9".repeat(40), undefined);
        expect(workspace.changeLines).not.toHaveBeenCalled();
      } else expect(workspace.changeLines).toHaveBeenCalled();
      expect(lines()).toBeUndefined();
      expect(cards().find((card) => card.taskId === taskId)?.body).not.toContain("+0");

      // A readable version: the signed counts in the open, their words on rest.
      seedDelivery(tasks, taskId, { headSha: first, ci: "green", ciAt: Date.now() });
      await tick();
      expect(lines()).toBe(
        `<span data-fact="lines" title="${changeLinesWords(128, 42)}"><span class="${SETTLE_FACT_VALUE_CLASS}">${changeLinesShortWords(128, 42)}</span></span>`,
      );
      expect(tasks.get(taskId)?.delivery?.changeLines).toMatchObject({
        base,
        head: first,
        added: 128,
        deleted: 42,
      });
      const body = cards().find((card) => card.taskId === taskId)?.body ?? "";
      expect(body.indexOf('data-fact="checks"')).toBeLessThan(body.indexOf('data-fact="lines"'));
      expect(body.indexOf('class="inf-foot-ref"')).toBeLessThan(body.indexOf('data-fact="lines"'));

      seedDelivery(tasks, taskId, { headSha: revised, ci: "green", ciAt: Date.now() });
      await tick();
      expect(lines()).toContain(changeLinesWords(1204, 7));

      // No old count is substituted for an unavailable newer version.
      seedDelivery(tasks, taskId, { headSha: "9".repeat(40) });
      await tick();
      expect(lines()).toBeUndefined();

      if (remote) {
        // A computer returning another version is not proof of the offered version.
        revision.mockResolvedValue({
          headSha: first,
          changedFiles: ["src/meter.ts"],
          changeLines: { base, added: 128, deleted: 42 },
        });
        seedDelivery(tasks, taskId, { headSha: "8".repeat(40) });
        await tick();
        expect(lines()).toBeUndefined();
        expect(tasks.get(taskId)?.delivery?.changeLines?.head).toBe(revised);

        let finish!: (reading: Awaited<ReturnType<typeof revision>>) => void;
        revision.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        seedDelivery(tasks, taskId, { headSha: "7".repeat(40) });
        await tick();
        seedDelivery(tasks, taskId, { headSha: first });
        finish({
          headSha: "7".repeat(40),
          changedFiles: ["src/meter.ts"],
          changeLines: { base, added: 999, deleted: 999 },
        });
        await tick();
        expect(tasks.get(taskId)?.delivery?.changeLines?.head).toBe(first);
        expect(lines()).toContain(changeLinesWords(128, 42));
        expect(lines()).not.toContain("999");
      }
    },
  );

  it("names the DISPATCHED model on the card's top line, never the routing choice (review F1)", async () => {
    const crewmate = fakeCrewmate({ modelLabel: "Mock 1" });
    // The router chose one model, but the transport actually served
    // another (fm-mock/mock-1, fakeCrewmate's modelRef): the card names
    // what served, by the session's own word, on its top line. Its foot
    // names no model (INF-3709's plan: the top line already does).
    const { supervisor, specs, cards } = setup(crewmate, {
      routedModel: { provider: "anthropic", id: "claude-fable-5" },
    });
    // The captain's word on care keeps this at the quick tier, so the
    // completion card publishes bare and the strip is what is under test.
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the keychain prompt",
      intent: intentOf("fix the keychain thing"),
      shape: { rigor_ask: "quick" },
    });
    await tick();
    // INF-2744: autonomy off, so the merge card stays up with its buttons
    // instead of the app merging from it as it goes up.
    vi.spyOn(supervisor.facts, "taskAutonomy").mockReturnValue(false);
    (specs[0] as CrewmateSpec).onCard?.({
      requiredActions: [],
      title: "The keychain prompt is fixed",
      body: completionBody(
        "<p>The prompt no longer fires.</p><ul><li>Verified on a packaged build.</li></ul>",
      ),
      actions: [
        { id: "merge", label: "Land locally", default: true, effect: SETTLE_MERGE },
        { id: "discard", label: "Discard", danger: true, effect: SETTLE_DISCARD },
      ],
    });
    await tick();
    const card = cards().find((each) => each.taskId === taskId && each.actions.length > 0);
    expect(card?.model).toBe("Mock 1");
    const body = card?.body;
    expect(body).not.toContain("claude-fable-5");
    expect(body).not.toContain("Mock 1");
    expect(body).not.toContain("mock-1");
    const project = body?.indexOf('data-fact="project"') ?? -1;
    const care = body?.indexOf('data-fact="care"') ?? -1;
    expect(project).toBeGreaterThanOrEqual(0);
    expect(care).toBeGreaterThan(project);
  });

  it("keeps the task record on the model that answers, says what moved it, and names it on the card (FI3-967)", async () => {
    const opus55 = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const opus48 = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-4-8" };
    const served = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
    const crewmate = fakeCrewmate({ model: opus55, modelLabel: "Claude Opus 5.5" });
    const { supervisor, specs, cards, tasks, events } = setup(crewmate, { routedModel: opus55 });
    const { taskId } = await supervisor.intake.commission({
      title: "Read the Mac mini's network logs",
      intent: intentOf("find why adding the computer by address fails"),
      shape: { rigor_ask: "quick" },
    });
    await tick();
    // INF-2744: autonomy off, so the merge card stays up with its buttons
    // instead of the app merging from it as it goes up.
    vi.spyOn(supervisor.facts, "taskAutonomy").mockReturnValue(false);
    const moves = () =>
      tasks.timeline(taskId).filter((event) => event.kind === "note" && event.data?.servedModel);
    expect(tasks.get(taskId)?.model).toBe(served(opus55));

    crewmate.emit({ type: "model_served", model: opus55 });
    expect(moves()).toEqual([]);

    // Claude Code moved the session after Opus 5.5's safeguards stopped a reply.
    crewmate.emit({
      type: "model_served",
      model: opus48,
      fallback: { from: opus55, category: "cyber" },
    });
    expect(tasks.get(taskId)?.model).toBe(served(opus48));
    const [moved] = moves();
    expect(moved?.data).toEqual({
      servedModel: served(opus48),
      from: served(opus55),
      fallback: { from: served(opus55), category: "cyber" },
      news: true,
    });
    const record = tasks.get(taskId);
    if (!record || !moved) throw new Error("the move was not recorded");
    expect(taskFeedLine(record, moved)).toMatchObject({
      kind: "warn",
      text: "Moved from claude-opus-5-5 to claude-opus-4-8 after claude-opus-5-5's safeguards stopped a reply",
      event: "note",
    });
    // Owner-only: the session's word never reaches the feed as its own event.
    expect(events.some((event) => (event as { type: string }).type === "model_served")).toBe(false);

    // The completion card names the model doing the work now on its top
    // line (its foot names no model, INF-3709's plan): a session's own word
    // follows the model that answers, as a Claude session's does.
    crewmate.modelLabel = () => "Claude Opus 4.8";
    (specs[0] as CrewmateSpec).onCard?.({
      requiredActions: [],
      title: "Adding a computer by its address works",
      body: completionBody(
        "<p>The relay now answers.</p><ul><li>Verified on the Mac mini.</li></ul>",
      ),
      actions: [
        { id: "merge", label: "Land locally", default: true, effect: SETTLE_MERGE },
        { id: "discard", label: "Discard", danger: true, effect: SETTLE_DISCARD },
      ],
    });
    await tick();
    expect(cards().find((card) => card.taskId === taskId && card.actions.length > 0)?.model).toBe(
      "Claude Opus 4.8",
    );

    // A reattach asked for the routed model again, and the client honored it.
    crewmate.emit({ type: "model_served", model: opus55 });
    expect(tasks.get(taskId)?.model).toBe(served(opus55));
    const back = moves().at(-1);
    expect(back?.data).toEqual({
      servedModel: served(opus55),
      from: served(opus48),
      news: true,
    });
    const now = tasks.get(taskId);
    if (!now || !back) throw new Error("the move back was not recorded");
    expect(taskFeedLine(now, back)).toMatchObject({
      kind: "info",
      text: "Moved from claude-opus-4-8 to claude-opus-5-5",
    });
  });

  it("turns a merge card back while a wait would refuse the click, and takes it once the wait is gone", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, specs, cards } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the meter",
      intent: intentOf("fix it"),
      shape: { rigor_ask: "quick" },
    });
    await tick();
    // INF-2744: autonomy off, so the merge card stays up with its buttons
    // instead of the app merging from it as it goes up.
    vi.spyOn(supervisor.facts, "taskAutonomy").mockReturnValue(false);
    const spec = specs[0] as CrewmateSpec;
    spec.onFollowup?.({ title: "Live checks", goal: "g", why: "w", blocksMe: true });
    const blocker = tasks.graph.blockers(taskId)[0];
    const card = () => ({
      requiredActions: [],
      title: "The meter is fixed",
      body: completionBody("<p>Fixed.</p><ul><li>Verified.</li></ul>"),
      actions: [
        { id: "merge", label: "Merge PR", default: true, effect: SETTLE_MERGE },
        { id: "discard", label: "Discard", danger: true, effect: SETTLE_DISCARD },
      ],
    });
    expect(() => spec.onCard?.(card())).toThrow(
      /Card refused: this task still waits on open work.*Live checks/,
    );
    expect(cards().some((c) => c.taskId === taskId && c.actions.length > 0)).toBe(false);

    tasks.graph.unlink(blocker?.id ?? "", taskId, "blocks", "firstmate");
    spec.onCard?.(card());
    await tick();
    expect(cards().some((c) => c.taskId === taskId && c.actions.length > 0)).toBe(true);
  });

  it("a crewmate's follow-up is its own task, not a child, and notes progress on its timeline", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks, specs, ops, events } = setup(crewmate);
    const { taskId } = await supervisor.intake.commission({
      title: "Fix the meter",
      intent: intentOf("fix it"),
    });
    await tick();
    const spec = specs[0] as CrewmateSpec;
    const text = spec.onFollowup?.({
      title: "Flaky meter test",
      goal: "The meter test passes ten runs in a row",
      why: "it failed twice in the suite while I was working",
    });
    expect(text).toBe(
      'Filed follow-up SCR-2 "Flaky meter test", discovered from your task and not holding it up. It starts by itself when there is room; keep going on your own task.',
    );
    const followup = tasks.byKey("SCR-2");
    expect(followup).toMatchObject({
      parentId: null,
      projectId: tasks.get(taskId)?.projectId,
      status: "open",
      startPolicy: "when-ready",
      goal: "The meter test passes ten runs in a row",
    });
    expect(followup?.prompt).toContain(
      `${FOLLOWUP_PROVENANCE_OPENING} crewmate 1 while working on "Fix the meter" (SCR-1)`,
    );
    expect(tasks.graph.discoveredFrom(taskId).map((r) => r.id)).toEqual([followup?.id]);
    expect(tasks.graph.blockers(taskId)).toEqual([]);
    expect(events).toContainEqual({
      type: "firstmate_note",
      text: "Task Fix the meter follow-up filed: SCR-2 Flaky meter test",
    });
    // Filing is cheap (cards/tasks/agents P0, WI-4): a row, a link and a
    // feed line, never a wake of its own.
    expect(ops).toEqual([]);
    // Filing must never gate the work the captain actually asked for.
    expect(tasks.graph.openChildren(taskId)).toEqual([]);
    expect(tasks.graph.closeRefusal(taskId)).toBeUndefined();
    expect(tasks.graph.blockerRefusal(taskId)).toBeUndefined();

    // blocks_me records that the origin waits on it - the one thing that does.
    expect(spec.onFollowup?.({ title: "Unblock", goal: "g", why: "w", blocksMe: true })).toContain(
      "and blocking it: your task cannot land until this one closes",
    );
    expect(tasks.graph.blockers(taskId).map((r) => r.key)).toEqual(["SCR-3"]);
    expect(ops).toEqual([]);
    expect(tasks.graph.blockerRefusal(taskId)?.text).toMatch(/while it waits on: SCR-3 "Unblock"/);
    // Held on request, so the origin's later report still wakes the first mate for it.
    tasks.updateFields(tasks.byKey("SCR-3")?.id ?? "", { startPolicy: "on-request" }, "host");

    // The Firstmate hears about both with the report, in one wake.
    crewmate.emit({ type: "assistant_delta", taskId, text: "Meter fixed; two follow-ups filed." });
    crewmate.emit({ type: "turn_end", taskId });
    crewmate.finishPrompt();
    await tick();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toContain(`[fm-op] crewmate 1 reported on task ${taskId} "Fix the meter"`);
    expect(ops[0]).toContain(
      'Filed this turn: SCR-2 "Flaky meter test" (not blocking), SCR-3 "Unblock" (blocks this task).',
    );
    // Facts only (v2.0): the wake says what waits and on what, not which tool starts it.
    expect(ops[0]).toContain("Each starts when it has room, discovered from this task.");
    expect(ops[0]).not.toContain("update_task");
    // The next turn's report names nothing filed: the list is per turn.
    await supervisor.steer.steerCrewmate(taskId, "carry on");
    crewmate.emit({ type: "assistant_delta", taskId, text: "Nothing more to file today." });
    crewmate.emit({ type: "turn_end", taskId });
    crewmate.finishPrompt();
    await tick();
    expect(ops).toHaveLength(2);
    expect(ops[1]).toContain("Nothing more to file today.");
    expect(ops[1]).not.toContain("Filed this turn");

    // A plan rides the note as declared (FI3-734); one no surface could draw is refused in words, writing nothing.
    const plan = [{ label: "Fix the meter", short: "Fix", state: "current" }];
    expect(spec.onProgress?.("briefed", plan)).toBe(
      "Noted on your task's timeline, with your plan.",
    );
    expect(tasks.timeline(taskId).at(-1)).toMatchObject({ kind: "progress", data: { plan } });
    const before = tasks.timeline(taskId).length;
    expect(spec.onProgress?.("odd", [{ label: "x", short: "x", state: "soon" }])).toMatch(
      /^plan was refused at plan\[0\]\[state\]/,
    );
    expect(tasks.timeline(taskId)).toHaveLength(before);
    // A note that omits the list keeps the last one (INF-484 move 5).
    expect(spec.onProgress?.("tests pass; opening the PR")).toBe(
      "Noted on your task's timeline; your last plan stands.",
    );
    expect(tasks.timeline(taskId)).toHaveLength(before + 1);
    expect(spec.onProgress?.("tests pass; opening the PR", plan)).toBe(
      "Noted on your task's timeline, with your plan.",
    );
    expect(tasks.timeline(taskId).at(-1)).toMatchObject({
      kind: "progress",
      actor: "crewmate",
      text: "tests pass; opening the PR",
      feed: false,
    });
    expect(() => spec.onFollowup?.({ title: "", goal: "g", why: "w" })).toThrow(/title/);
    expect(() => spec.onProgress?.("   ")).toThrow(/text is required/);
  });
});
