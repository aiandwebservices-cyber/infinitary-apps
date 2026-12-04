/**
 * The generic graph pieces a parent task with child steps runs on
 * (docs/sequences.md), driven through a real CrewSupervisor and the crew
 * harness (tests/helpers/crewHarness.ts). Split from intake.taskGraph.test.ts.
 */
import type { Card } from "@shared/cards";
import type { WorkShape } from "@shared/routingPolicy";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  handedCard,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { tableRowsRead } from "../../../tests/helpers/tableRowsRead";
import type { KindInput } from "../routing/kindClassifier";
import { tierFor } from "../routing/policy";
import { FIRSTMATE_RECIPIENT } from "../storage/inboxStore";
import type { TaskEvent } from "../storage/taskEventStore";
import type { TaskRecord } from "../storage/taskRecords";
import { seedTask } from "../tasks/seedTask";
import { taskFeedLine } from "../tasks/taskFeed";

fakeCrewTimersEachTest();

describe("parent tasks with planned children", () => {
  const byTitle = {
    classify: async (input: KindInput) =>
      input.title.startsWith("Plan")
        ? ({ kind: "plan", source: "classifier:test", version: "kc1" } as const)
        : ({ kind: "implement", source: "classifier:test", version: "kc1" } as const),
  };

  /** A plan step under a container, its card up, and an implement step planned behind it. */
  async function plannedBehindAPlan() {
    const planner = fakeCrewmate();
    const builder = fakeCrewmate();
    const decideCalls: { shape: WorkShape }[] = [];
    // Serve the policy's requested slot, rather than hardcoding high for every shape.
    const routeResult: import("../routing/router").RouteResult = {
      choice: { provider: "openai-codex", id: "gpt-6-sol" },
      bucket: "high",
      servedBucket: "high",
      rule: "R2",
    };
    const harness = setup(planner, {
      crewmates: [builder],
      classifier: byTitle,
      routeResult,
      onRouteDecide: (args) => {
        decideCalls.push(args);
        const tier = tierFor(args.shape);
        Object.assign(routeResult, tier, { servedBucket: tier.bucket });
      },
    });
    const { supervisor, tasks, specs, cards } = harness;
    const parent = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Declutter the settings page",
      intent: intentOf("the settings page feels cluttered"),
    });
    const plan = await supervisor.intake.commission({
      title: "Plan: ways to declutter settings",
      intent: {
        goal: "propose two or three directions as one card",
        userWords: "the settings page feels cluttered",
        constraints: [{ kind: "read-only" }],
      },
      parent: parent.key,
    });
    await tick();
    const planKey = tasks.get(plan.taskId)?.key ?? plan.taskId;
    const implement = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Implement the accepted direction",
      intent: intentOf("implement the accepted direction"),
      parent: parent.key,
      shape: { basis: planKey },
    });
    specs[0]?.onCard?.({
      title: "Two ways to declutter settings",
      body: "<p>Two directions.</p><ul><li>A: hide rare rows.</li><li>B: group into sections.</li></ul>",
      asking: true,
      actions: [
        { id: "a", label: "Hide rare rows" },
        { id: "b", label: "Group into sections", default: true },
      ],
    });
    await tick();
    const card = cards().find((entry) => entry.taskId === plan.taskId) as Card;
    return { ...harness, planner, builder, decideCalls, parent, plan, planKey, implement, card };
  }

  it("verifies a planned child's basis when it starts, not when it was planned", async () => {
    const {
      supervisor,
      tasks,
      planner,
      builder,
      decideCalls,
      sessionSpecs,
      plan,
      planKey,
      implement,
      card,
    } = await plannedBehindAPlan();
    // Planned while the plan was still running: recorded, not believed yet.
    expect(tasks.get(implement.id)?.shape).toMatchObject({ basis: planKey });
    expect(tasks.graph.basisOf(implement)).toEqual({ ref: planKey, verified: false });

    const asked = supervisor.cards.addMessage(
      card.id,
      "captain",
      "B, but keep the gear icon where it is",
    );
    planner.emit({
      type: "assistant_delta",
      taskId: plan.taskId,
      text: "Two directions; B groups the rows into sections.",
    });
    supervisor.cards.addMessage(
      card.id,
      "crewmate",
      "B groups the rows into sections and keeps the gear icon in place.",
      undefined,
      undefined,
      undefined,
      false,
      { answersMessage: asked.id },
    );
    planner.emit({ type: "turn_end", taskId: plan.taskId });
    planner.finishPrompt();
    await tick();
    supervisor.cardActions.act(card.id, "b");
    await tick();
    expect(tasks.get(plan.taskId)).toMatchObject({ status: "done", closedReason: "answered" });

    expect(await supervisor.starts.startQueuedNow(implement.key)).toContain(
      `${implement.key} "Implement the accepted direction" is starting.`,
    );
    await tick();
    expect(tasks.get(implement.id)?.status).toBe("active");
    const shape = decideCalls.at(-1)?.shape as WorkShape;
    expect(shape).toMatchObject({ kind: "implement", basis: planKey, basis_verified: true });
    expect(tierFor(shape)).toMatchObject({ rule: "R4", bucket: "medium" });
    // The verdict is read, never written back: the record keeps the basis
    // as named, and the row's tier follows the grounded route.
    const started = tasks.get(implement.id);
    expect(started?.shape).not.toHaveProperty("basis_verified");
    expect(started && tasks.graph.basisOf(started)).toEqual({ ref: planKey, verified: true });
    expect(started?.difficulty).toBe("medium");
    expect(sessionSpecs[0]?.thinking.level).toBe("xhigh");
    expect(sessionSpecs[1]?.thinking.level).toBe("medium");
    console.log(
      "Finished-plan dispatch",
      JSON.stringify({
        planner: { shape: decideCalls[0]?.shape, thinkingLevel: sessionSpecs[0]?.thinking.level },
        builder: {
          shape,
          difficulty: started?.difficulty,
          thinkingLevel: sessionSpecs[1]?.thinking.level,
        },
      }),
    );
    const brief = builder.promptCalls[0] ?? "";
    expect(brief).toContain(`grounded in ${planKey}`);
    expect(brief).toContain("Two directions; B groups the rows into sections.");
    expect(handedCard(brief).body).toContain("<li>B: group into sections.</li>");
    expect(brief).toContain("- captain: B, but keep the gear icon where it is");
    expect(brief).toContain('The captain closed it by choosing "Group into sections".');
  });

  it("hands accepted task-card selections to exactly one existing successor, including recovery reads", async () => {
    const {
      supervisor,
      tasks,
      planner,
      builder,
      specs,
      sessions,
      cardStore,
      parent,
      plan,
      planKey,
      implement,
      card,
    } = await plannedBehindAPlan();
    specs[0]?.onCard?.({
      id: card.id,
      title: "Task cards",
      body: "<p>Make task popovers normal cards.</p><p>Proposal default: one record.</p>",
      actions: [
        { id: "abandon", label: "Abandon" },
        { id: "defer", label: "Save and defer" },
        { id: "agree", label: "Approve and build", default: true },
      ],
    });
    planner.finishPrompt();
    await tick();
    tasks.turns.recordReport(plan.taskId, {
      text: "Task cards: one record proposed; count still unresolved.",
    });
    const answers = [
      { name: "q2_count", values: ["many"], labels: ["One per task"], changed: true },
    ];
    supervisor.cardActions.act(card.id, "agree", "chrome", { answers });
    await tick();
    const saved = supervisor.cards.newestResolutionForTask(plan.taskId);
    expect(saved).toMatchObject({ action: "agree", answers });
    expect(saved?.offer?.body).toContain("Proposal default: one record");
    cardStore.upsert({ ...card, id: `${card.id}-retired`, createdAt: card.createdAt + 1 });
    await vi.advanceTimersByTimeAsync(1);
    cardStore.resolve(`${card.id}-retired`, "task-retired");
    expect(cardStore.resolvedSince(0, 1, () => true, plan.taskId)[0]?.action).toBe("task-retired");
    expect(supervisor.cards.newestResolutionForTask(plan.taskId)?.answers).toEqual(answers);
    // A plan that also shipped ends on a merge card: it never replaces the answered card (FI3-658).
    cardStore.upsert({
      ...card,
      id: `${card.id}-merge`,
      createdAt: card.createdAt + 2,
      body: "<p>Completion card body.</p>",
      actions: [
        {
          id: "merge",
          label: "Merge",
          variant: "primary",
          effect: { kind: "merge", after: "close" },
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(1);
    cardStore.resolve(`${card.id}-merge`, "merge");

    // The Firstmate decides to start on acceptance; the generic host never parses "Agree".
    expect(await supervisor.starts.startQueuedNow(implement.key)).toContain("is starting.");
    await tick();
    expect(builder.promptCalls[0]).toContain(`grounded in ${planKey}`);
    expect(builder.promptCalls[0]).toContain('q2_count: "One per task" (many), changed');
    expect(handedCard(builder.promptCalls[0] ?? "").body).toContain("Proposal default: one record");
    expect(handedCard(builder.promptCalls[0] ?? "").body).not.toContain("Completion card body.");
    expect(builder.promptCalls[0]).not.toContain("Completion card body.");
    expect(builder.promptCalls[0]).toContain("The captain's latest submitted settings/answers");
    const starts = sessions.open.mock.calls.length;
    supervisor.cardActions.act(card.id, "agree", "chrome", { answers });
    expect(await supervisor.starts.startQueuedNow(implement.key)).toContain("not queued work");
    await tick();
    expect(sessions.open.mock.calls).toHaveLength(starts);
    expect(
      tasks.graph.children(parent.id).filter((child) => child.shape?.basis === planKey),
    ).toHaveLength(1);
    expect(tasks.get(parent.id)).toMatchObject({
      status: "open",
      startPolicy: "on-request",
      assignee: null,
    });
  });

  for (const label of [
    "This chooses a plan, not permission to implement",
    "Use these settings",
    "Hold until welcome merges",
  ]) {
    it(`records ${label} without the host granting a build`, async () => {
      const { supervisor, tasks, planner, specs, plan, implement, card } =
        await plannedBehindAPlan();
      specs[0]?.onCard?.({
        id: card.id,
        title: "Design choice",
        body: `<p>${label}</p><p>This records the choice without a build.</p>`,
        ...(label === "Hold until welcome merges" ? { asking: true } : { designOnly: true }),
        actions: [
          { id: "select", label, default: true },
          { id: "keep-looking", label: "Keep looking" },
        ],
      });
      planner.finishPrompt();
      await tick();
      supervisor.cardActions.act(card.id, "select");
      await tick();
      expect(tasks.get(plan.taskId)?.status).toBe("done");
      expect(tasks.get(implement.id)).toMatchObject({ status: "open", startPolicy: "on-request" });
    });
  }

  it("starts a planned child ungrounded when its basis never answered", async () => {
    const { supervisor, tasks, builder, decideCalls, planKey, implement } =
      await plannedBehindAPlan();
    await supervisor.starts.startQueuedNow(implement.key);
    await tick();
    const shape = decideCalls.at(-1)?.shape as WorkShape;
    expect(shape).toMatchObject({ kind: "implement", basis: planKey, basis_verified: false });
    expect(tierFor(shape)).toMatchObject({ rule: "R3", bucket: "high" });
    const started = tasks.get(implement.id);
    expect(started && tasks.graph.basisOf(started)).toEqual({ ref: planKey, verified: false });
    expect(builder.promptCalls[0] ?? "").not.toContain("grounded in");
  });

  // INF-3846 piece 1: the secrets work stream's parent read finished 224 ms
  // after its plan was approved, before the first mate filed the parts the
  // plan named under it (INF-1492, INF-774).
  it("keeps a container open until the first mate has acted on its plan's approval", async () => {
    const planner = fakeCrewmate();
    const { supervisor, tasks, specs, cards, inbox } = setup(planner, { classifier: byTitle });
    const parent = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Move website sign-ins into Settings → Secrets",
      intent: intentOf("move website sign-ins into the new Secrets tab once it is ready"),
    });
    const plan = await supervisor.intake.commission({
      title: "Plan moving website sign-ins into Secrets",
      intent: {
        goal: "propose how the sign-ins move as one card",
        userWords: "move website sign-ins into the new Secrets tab once it is ready",
        constraints: [{ kind: "read-only" }],
      },
      parent: parent.key,
    });
    await tick();
    specs[0]?.onCard?.({
      title: "Move the sign-ins in one piece",
      body: "<p>One piece: the section moves once the Secrets tab ships.</p>",
      asking: true,
      actions: [
        { id: "build", label: "Approve and build", default: true },
        { id: "abandon", label: "Abandon", declines: true },
      ],
    });
    planner.emit({ type: "turn_end", taskId: plan.taskId });
    planner.finishPrompt();
    await tick();
    const card = cards().find((entry) => entry.taskId === plan.taskId) as Card;
    supervisor.cardActions.act(card.id, "build");
    await tick();
    expect(tasks.get(plan.taskId)).toMatchObject({ status: "done", closedReason: "answered" });

    // The approval waits on the first mate's lane: the parent stays open.
    expect(inbox.holdsUnhandled(FIRSTMATE_RECIPIENT, plan.taskId)).toBe(true);
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(parent.id)?.status).toBe("open");

    // Its turn files the part the plan named, and the parent holds it.
    const part = supervisor.intake.plan({
      startPolicy: "on-request",
      title: "Move Website sign-ins into Settings → Secrets",
      intent: intentOf("move the section"),
      parent: parent.key,
    });
    inbox.ack(inbox.allFor(FIRSTMATE_RECIPIENT).map((row) => row.id));
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(parent.id)?.status).toBe("open");
    expect(tasks.get(part.id)?.parentId).toBe(parent.id);

    // INF-4509: the first mate's own turn closes the last part, which purges
    // that part's news. The parent waits for the turn's end, and the close's
    // answer names the parent, its goal and its basis for the first mate.
    supervisor.intake.firstmateTurnBegan();
    supervisor.intake.dropTask(part.id, { reason: "not wanted" });
    expect(inbox.holdsUnhandled(FIRSTMATE_RECIPIENT, part.id)).toBe(false);
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(parent.id)?.status).toBe("open");
    const note = supervisor.intake.parentCloseNote(part.id);
    expect(note).toContain(
      `${tasks.get(part.id)?.key} was the last open part of ${tasks.get(parent.id)?.key}`,
    );
    expect(note).toContain("closes as finished when this turn ends");
    expect(note).toContain(`"${tasks.get(parent.id)?.intent?.goal}"`);
    expect(supervisor.intake.parentCloseNote(plan.taskId)).toContain(
      `${tasks.get(parent.id)?.key}`,
    );

    // A turn that filed nothing leaves nothing to wait for: the parent closes as it ends.
    supervisor.intake.firstmateTurnEnded();
    expect(tasks.get(parent.id)).toMatchObject({ status: "done", closedReason: "finished" });
    expect(supervisor.intake.parentCloseNote(part.id)).toBe("");
  });

  // INF-4509: a part filed in that turn keeps the parent open past its end.
  it("keeps a container open when the turn that closed its last part files another", async () => {
    const { supervisor, tasks } = setup(fakeCrewmate());
    const planOf = (title: string, parent?: string) =>
      supervisor.intake.plan({
        startPolicy: "on-request",
        title,
        intent: intentOf(title),
        ...(parent ? { parent } : {}),
      });
    const container = planOf("Rebuild the home page around the hero shots");
    const shot = planOf("Record the first hero shot", container.key);
    supervisor.intake.firstmateTurnBegan();
    tasks.close(shot.id, { status: "done", reason: "answered", actor: "firstmate" });
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(container.id)?.status).toBe("open");
    const build = planOf("Build the page in the site project", container.key);
    supervisor.intake.firstmateTurnEnded();
    expect(tasks.get(container.id)?.status).toBe("open");
    expect(supervisor.intake.parentCloseNote(shot.id)).toBe("");
    expect(tasks.get(build.id)).toMatchObject({ status: "open", parentId: container.id });
  });

  it("opens a container again when a part is filed or moved under it, and no other closed parent", async () => {
    const { supervisor, tasks } = setup(fakeCrewmate());
    const planOf = (title: string, parent?: string) =>
      supervisor.intake.plan({
        startPolicy: "on-request",
        title,
        intent: intentOf(title),
        ...(parent ? { parent } : {}),
      });
    const container = planOf("Declutter the settings page");
    tasks.close(planOf("Plan it", container.id).id, {
      status: "done",
      reason: "answered",
      actor: "captain",
    });
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(container.id)).toMatchObject({ status: "done", closedReason: "finished" });

    const build = planOf("Build it", container.id);
    expect(tasks.get(container.id)).toMatchObject({
      status: "open",
      closedReason: null,
      closedAt: null,
      startPolicy: "on-request",
    });
    expect(tasks.timeline(container.id).at(-1)).toMatchObject({
      actor: "firstmate",
      kind: "status",
      text: `open again: a part was filed under it (${build.key})`,
      data: { status: "open", reopened: true },
    });
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(container.id)?.status).toBe("open");

    supervisor.intake.dropTask(build.id, { reason: "not wanted" });
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(container.id)?.status).toBe("done");
    const loose = planOf("Group the rows");
    tasks.setParent(loose.id, container.id, "firstmate");
    expect(tasks.get(container.id)?.status).toBe("open");

    // A parent that closed for its own reasons keeps its close: the part carries its work on.
    const merged = planOf("Fix the meter");
    tasks.close(merged.id, { status: "done", reason: "merged", actor: "host" });
    const dropped = planOf("Rename the dock");
    tasks.close(dropped.id, { status: "dropped", reason: "cancelled", actor: "captain" });
    planOf("Follow the meter fix", merged.key);
    tasks.setParent(loose.id, dropped.id, "firstmate");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(merged.id)).toMatchObject({ status: "done", closedReason: "merged" });
    expect(tasks.get(dropped.id)).toMatchObject({ status: "dropped", closedReason: "cancelled" });
  });

  // INF-3846 review: opening a container must never leave it waiting on its
  // own part while that part waits on it, a loop nothing would ever wake.
  it("refuses a part under a closed container that waits on it, and opens no container into that loop", async () => {
    const { supervisor, tasks } = setup(fakeCrewmate());
    const planOf = (title: string, parent?: string, blockedBy?: string[]) =>
      supervisor.intake.plan({
        startPolicy: "on-request",
        title,
        intent: intentOf(title),
        ...(parent ? { parent } : {}),
        ...(blockedBy ? { blockedBy } : {}),
      });
    const container = planOf("Declutter the settings page");
    tasks.close(planOf("Plan it", container.id).id, {
      status: "done",
      reason: "answered",
      actor: "captain",
    });
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(container.id)?.status).toBe("done");
    const closedAt = tasks.get(container.id)?.closedAt;

    expect(() => planOf("Build it", container.key, [container.key])).toThrow("Circular wait");
    const between = planOf("Agree the layout", undefined, [container.key]);
    expect(() => planOf("Build it", container.key, [between.key])).toThrow("Circular wait");
    expect(() => tasks.setParent(between.id, container.id, "firstmate")).toThrow(
      `Refused: ${container.key} would wait on its part ${between.key}`,
    );
    // Each refusal rolled its opening back.
    expect(tasks.get(container.id)).toMatchObject({ status: "done", closedAt });
    expect(tasks.get(between.id)?.parentId).toBeNull();

    // A record an earlier release left with that loop stays as it is.
    const stream = planOf("Secrets management");
    const part = planOf("Encrypt saved sign-ins", stream.id);
    tasks.close(stream.id, {
      status: "done",
      reason: "finished",
      actor: "host",
      data: { container: true },
    });
    tasks.graph.link(stream.id, part.id, "blocks", "firstmate");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(stream.id)?.status).toBe("done");
    // Nor does a part filed or moved under it with no wait of its own.
    expect(() => planOf("Rotate the keys", stream.key)).toThrow("Circular wait");
    const loose = planOf("Audit the keychain");
    expect(() => tasks.setParent(loose.id, stream.id, "firstmate")).toThrow("Circular wait");
    expect(tasks.get(stream.id)?.status).toBe("done");
    expect(tasks.get(loose.id)?.parentId).toBeNull();
  });

  it("opens again each container an earlier release closed while a part under it is live", async () => {
    const { supervisor, tasks } = setup(fakeCrewmate());
    const planOf = (title: string, parent?: string) =>
      supervisor.intake.plan({
        startPolicy: "on-request",
        title,
        intent: intentOf(title),
        ...(parent ? { parent } : {}),
      });
    // INF-774's record: its plan approved, the host's container close, then
    // parts filed under the closed parent, as an earlier release allowed.
    const stream = planOf("Secrets management");
    const part = planOf("Encrypt saved sign-ins", stream.id);
    tasks.close(stream.id, {
      status: "done",
      reason: "finished",
      actor: "host",
      text: "everything under it is finished",
      data: { container: true },
    });
    // The captain's own drop keeps its open parts planned on purpose.
    const dropped = planOf("Rename the dock");
    const kept = planOf("Pick the new name", dropped.id);
    tasks.close(dropped.id, { status: "dropped", reason: "cancelled", actor: "captain" });

    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(stream.id)).toMatchObject({ status: "open", closedReason: null });
    expect(tasks.timeline(stream.id).at(-1)).toMatchObject({
      actor: "host",
      text: "open again: a part under it is still open",
    });
    expect(tasks.get(part.id)?.status).toBe("open");
    expect(tasks.get(dropped.id)?.status).toBe("dropped");
    expect(tasks.get(kept.id)?.status).toBe("open");
    const lines = tasks.timeline(stream.id).length;
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.timeline(stream.id)).toHaveLength(lines);
  });

  it("closes a parent no crewmate holds once every child is closed", async () => {
    const { supervisor, tasks } = setup(fakeCrewmate());
    const planOf = (title: string, parent?: string) =>
      supervisor.intake.plan({
        startPolicy: "on-request",
        title,
        intent: intentOf(title),
        ...(parent ? { parent } : {}),
      });
    const closeAs = (id: string, status: "done" | "dropped") =>
      tasks.close(id, {
        status,
        reason: status === "done" ? "merged" : "cancelled",
        actor: "host",
      });
    const lineFor = (id: string) => {
      const record = tasks.get(id) as TaskRecord;
      const event = tasks.timeline(id).at(-1) as TaskEvent;
      return taskFeedLine(record, event)?.text;
    };

    const both = planOf("Declutter the settings page");
    const a = planOf("Plan it", both.id);
    const b = planOf("Build it", both.id);
    closeAs(a.id, "done");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(both.id)?.status).toBe("open");
    closeAs(b.id, "done");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(both.id)).toMatchObject({ status: "done", closedReason: "finished" });
    expect(lineFor(both.id)).toBe("Done: everything under it is finished");

    const mixed = planOf("Fix the meter");
    closeAs(planOf("Reproduce it", mixed.id).id, "dropped");
    closeAs(planOf("Fix it", mixed.id).id, "done");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(mixed.id)).toMatchObject({ status: "done", closedReason: "finished" });

    const none = planOf("Rename the dock");
    closeAs(planOf("Plan the rename", none.id).id, "dropped");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(none.id)).toMatchObject({ status: "dropped", closedReason: "cancelled" });
    expect(lineFor(none.id)).toBe("Stopped: nothing under it went ahead");

    const waiting = planOf("Tidy the feed");
    closeAs(planOf("Plan the tidy", waiting.id).id, "done");
    planOf("Do the tidy", waiting.id);
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(waiting.id)?.status).toBe("open");

    // A parent that carries a crewmate is its crewmate's to settle.
    const held = seedTask(tasks, {
      id: "held1",
      title: "Own work",
      status: "completed",
      worktreeDir: "/w/held1",
    });
    closeAs(planOf("A part of it", held.id).id, "done");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(held.id)?.status).toBe("active");

    const alone = planOf("Someday");
    await supervisor.watch.sweepGates(Date.now());
    expect(tasks.get(alone.id)?.status).toBe("open");
  });

  /**
   * The sweep runs after every close and every minute. Reading each planned
   * parent's parts whole to find one still open held the main thread on a
   * record with over a hundred parents filed for later (INF-5130).
   */
  it("reads no part of a planned parent while one of its parts is open", async () => {
    const { supervisor, tasks } = setup(fakeCrewmate());
    const planOf = (title: string, parent?: string) =>
      supervisor.intake.plan({
        startPolicy: "on-request",
        title,
        intent: intentOf(title),
        ...(parent ? { parent } : {}),
      });
    const finished = (id: string) =>
      tasks.close(id, { status: "done", reason: "merged", actor: "host" });
    for (const title of ["Rename the dock", "Tidy the feed", "Move the meter"]) planOf(title);
    const closedParts: string[] = [];
    for (const title of ["Declutter the settings page", "Rebuild the home page"]) {
      const parent = planOf(title);
      for (const part of ["Plan it", "Build the first half"]) {
        const id = planOf(`${part}: ${title}`, parent.id).id;
        finished(id);
        closedParts.push(id);
      }
      planOf(`Build the second half: ${title}`, parent.id);
    }
    // A parent filed under another before its own last part closes, both
    // emptied by one close: the sweep that follows closes both.
    const inner = planOf("Fix the clock drift");
    const last = planOf("Reproduce the drift", inner.id);
    const outer = planOf("Make the clocks agree");
    tasks.setParent(inner.id, outer.id, "firstmate");
    finished(last.id);

    const { rows } = tableRowsRead("task_records", () => supervisor.intake.completeContainers());

    expect(rows.filter((row) => closedParts.includes(row.id as string))).toEqual([]);
    expect(tasks.get(inner.id)).toMatchObject({ status: "done", closedReason: "finished" });
    expect(tasks.get(outer.id)).toMatchObject({ status: "done", closedReason: "finished" });
  });

  it("names the basis's branch, or its kept work, and quotes its card's thread", async () => {
    const builder = fakeCrewmate();
    const { supervisor, tasks, cardStore } = setup(builder);
    seedTask(tasks, {
      id: "rep1",
      title: "Reproduce the meter bug",
      status: "completed",
      worktreeDir: "/w/rep1",
      branch: "fm/task-rep1",
      outcome: "reproduced: yes - the failing check is saved on the working copy.",
    });
    await supervisor.intake.commission({
      title: "Fix the meter",
      intent: intentOf("fix it"),
      shape: { basis: tasks.get("rep1")?.key ?? "rep1" },
    });
    await tick();
    const onBranch = builder.promptCalls.at(-1) ?? "";
    expect(onBranch).toContain(
      "Its work is on branch fm/task-rep1 in this repository (worktrees share refs: git log fm/task-rep1)",
    );
    expect(onBranch).not.toContain("What was said under its card");

    // An answer's working copy holds nothing of its answer (it commits
    // nothing, and the copy goes when it closes): no branch is named, the
    // report and card carry it.
    seedTask(tasks, {
      id: "rep0",
      title: "Reproduce the clock drift",
      status: "completed",
      worktreeDir: "/w/rep0",
      branch: "fm/task-rep0",
      shape: { kind: "reproduce", kind_source: "classifier:test", deliverable: "answer" },
      outcome: "reproduced: yes - the clock drifts a second a minute.",
    });
    await supervisor.intake.commission({
      title: "Fix the clock drift",
      intent: intentOf("fix it"),
      shape: { basis: tasks.get("rep0")?.key ?? "rep0" },
    });
    await tick();
    const onAnswer = builder.promptCalls.at(-1) ?? "";
    expect(onAnswer).toContain("reproduced: yes - the clock drifts a second a minute.");
    expect(onAnswer).not.toContain("fm/task-rep0");

    seedTask(tasks, {
      id: "rep2",
      title: "Reproduce the dock bug",
      status: "completed",
      worktreeDir: "/w/rep2",
      branch: "fm/task-rep2",
      outcome: "reproduced: yes",
    });
    tasks.close("rep2", { status: "dropped", reason: "superseded", actor: "firstmate" });
    tasks.placement.markWorkspaceRemoved("rep2");
    tasks.note("rep2", "working copy removed - 1 commit not in yet saved first", {
      news: false,
      data: {
        saved: { ref: "refs/infinitary/kept/rep2", sha: "abc", dirty: false, unlandedCommits: 1 },
      },
    });
    await supervisor.intake.commission({
      title: "Fix the dock",
      intent: intentOf("fix it"),
      shape: { basis: tasks.get("rep2")?.key ?? "rep2" },
    });
    await tick();
    const kept = builder.promptCalls.at(-1) ?? "";
    expect(kept).toContain("its work is saved in the repository at refs/infinitary/kept/rep2");
    expect(kept).not.toContain("Its work is on branch");

    seedTask(tasks, {
      id: "ans1",
      title: "Why the meter idles",
      status: "completed",
      outcome: "The claim query filters on repo_id.",
    });
    cardStore.upsert({
      id: "card-ans1-1",
      taskId: "ans1",
      author: "crewmate",
      priority: 1,
      title: "The claim query filters on repo_id",
      meta: "",
      body: "<p>The claim query filters on repo_id.</p>",
      actions: [],
      status: "ready",
      createdAt: Date.now(),
    });
    supervisor.cards.addMessage("card-ans1-1", "captain", "and the dock too?");
    supervisor.cards.addMessage("card-ans1-1", "crewmate", "Yes,\n the dock reads the same query.");
    await supervisor.intake.commission({
      title: "Fix the claim query",
      intent: intentOf("fix it"),
      shape: { basis: tasks.get("ans1")?.key ?? "ans1" },
    });
    await tick();
    const threaded = builder.promptCalls.at(-1) ?? "";
    expect(threaded).not.toContain("Its work is on branch");
    expect(threaded).not.toContain("its work is saved");
    expect(threaded).toContain(
      "What was said under its card, newest last:\n- captain: and the dock too?\n- crewmate: Yes,\n the dock reads the same query.",
    );
  });
});
