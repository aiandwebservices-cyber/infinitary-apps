import { inLanguage } from "@shared/i18n/current";
import { wordSaidMarks } from "@shared/i18n/said";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reboot,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { freshDatabase } from "../../../tests/helpers/database";
import { plannerWithPlanCard } from "../../../tests/helpers/planCards";
import { EMIT_CARD_TOOL } from "../pi/cardTool";
import { bindTool } from "../session/tools";
import { ScheduleStore } from "../storage/scheduleStore";
import { queueWaitOf } from "../tasks/queueWait";
import { seedTask } from "../tasks/seedTask";
import type { CrewmateSpec } from "./crewSession";
import { Scheduler } from "./scheduler";
import { lookOnClose, TASK_CLOSED_EVENT, TASK_EVENTS_ID, withTaskEvents } from "./taskEvents";
import type { WakeFacts } from "./wakes";

fakeCrewTimersEachTest();

/** The English of each saved fact in a card body, in order. */
const lines = (body: string) =>
  [...body.matchAll(/<(?:p|span|div)[^>]*data-inf-said="[^"]*"[^>]*>([^<]*)</g)].map((hit) =>
    (hit[1] ?? "").replaceAll("&quot;", '"'),
  );
/**
 * The app's strip of when each part and step starts in a plan card's body:
 * its lead, then each part's words by its number and each step's after them,
 * as the plan declared them, whichever row the chart draws them on; its
 * careful ticks, which one test owns, left out.
 */
const strip = (body: string) => {
  const start = body.indexOf('<section class="inf-plan-parts"');
  if (start < 0) return "";
  const section = body.slice(start, body.indexOf("</section>", start));
  const lead = section.match(/<div class="inf-plan-parts-k"[^>]*>[^<]*<\/div>/)?.[0] ?? "";
  const rows = [
    ...section.matchAll(
      /<li data-inf-plan-part="[^"]*"[^>]*><span class="inf-plan-part-n">(.*?)<\/span>(<div>.*?<\/div>)<span class="inf-gantt"/g,
    ),
  ].map((row) => ({
    number: Number(row[1]) || Number.POSITIVE_INFINITY,
    words: (row[2] ?? "").replace(
      /<label class="inf-plan-careful">[\s\S]*?<\/label>(<p class="inf-plan-careful-why">[^<]*<\/p>)?/g,
      "",
    ),
  }));
  return (
    lead +
    rows
      .sort((a, b) => a.number - b.number)
      .map((row) => row.words)
      .join("")
  );
};

/**
 * INF-7341's plan, part 4, which the captain chose to build now ("Build it now,
 * as a fourth part"): a part can wait for an outside event, such as another
 * project's release, and start_plan records that wait so the part starts when
 * the event comes. Automation is the real Scheduler over a migrated store, with
 * the app's own task events as the outside event a part waits for.
 */
describe("a part that waits for an outside event", () => {
  /** A plan whose card declares `parts`, with Automation bound as at home and the outside work it waits for. */
  async function withAutomation(parts: Record<string, unknown>[]) {
    let scheduler: Scheduler | undefined;
    let store: ScheduleStore | undefined;
    let outside: { id: string; key: string } | undefined;
    const declare = () => ({
      parts: parts.map((part) =>
        part.waits_for === "outside"
          ? {
              ...part,
              waits_for: {
                integration: TASK_EVENTS_ID,
                event: TASK_CLOSED_EVENT,
                filter: { task: outside?.key },
                why: "the runtime library's release",
              },
            }
          : part,
      ),
      required_actions: [],
    });
    const h = await plannerWithPlanCard({}, (harness) => {
      const seeded = seedTask(harness.tasks, {
        id: "library-release",
        title: "Ship the runtime library release",
        status: "running",
      });
      outside = { id: seeded.id, key: seeded.key || seeded.id };
      store = new ScheduleStore(freshDatabase());
      scheduler = new Scheduler({
        store,
        notify: vi.fn(),
        broadcastEvent: () => {},
        now: () => Date.now(),
        events: withTaskEvents(harness.tasks),
        endHold: (taskId, ruleId, events) =>
          harness.supervisor.holdRules.ran(taskId, ruleId, events),
        removed: (rule) => harness.supervisor.holdRules.ruleGone(rule),
      });
      harness.supervisor.holdRules.bindRules(scheduler);
      lookOnClose(harness.tasks, scheduler);
      return declare();
    });
    if (!scheduler || !store || !outside) throw new Error("Automation is not bound");
    const rules = scheduler;
    const saved = store;
    const release = outside;
    h.supervisor.cardActions.act(h.plan.id, "build");
    await tick();
    const part = (title: string) => {
      const row = h.tasks.list().find((entry) => entry.title === title);
      if (!row) throw new Error(`${title} was not filed`);
      return h.tasks.get(row.id) ?? row;
    };
    const waiting = (taskId: string) =>
      rules.rules().filter((rule) => rule.task === taskId && rule.state !== "completed");
    const ship = async () => {
      h.tasks.close(release.id, { status: "done", reason: "finished", actor: "host" });
      await rules.settled();
      await tick();
    };
    /** The first mate's wakes saying nothing watches for a part's event any more. */
    const unwatchedWakes = () =>
      h.ops.filter((op) => op.includes("is gone, so nothing will start it"));
    /** The event each of the plan's waiting parts watches for, as declared. */
    const watched = {
      integration: TASK_EVENTS_ID,
      event: TASK_CLOSED_EVENT,
      filter: { task: release.key },
    };
    return {
      ...h,
      scheduler: rules,
      store: saved,
      release,
      watched,
      part,
      waiting,
      ship,
      unwatchedWakes,
    };
  }

  const GUARD_PART = { id: "guard", title: "Add the sign-in guard", goal: "Guard it.", needs: [] };
  const SIGN_IN_PART = {
    id: "sign-in",
    title: "Add the provider sign-in",
    goal: "Offer the sign-in once the library ships it.",
    needs: [{ on: "guard", moment: "merged" }],
    waits_for: "outside",
  };
  const DOCS_PART = {
    id: "docs",
    title: "Document the provider sign-in",
    goal: "Say how to sign in.",
    needs: [],
    waits_for: "outside",
  };

  it("is filed unstarted, and starts once the event comes and its needs are met, never before", async () => {
    const h = await withAutomation([GUARD_PART, SIGN_IN_PART, DOCS_PART]);
    const started = h.supervisor.startPlan(h.taskId);
    if ("refused" in started) throw new Error(started.refused);
    await tick();
    expect(started.watched.map((entry) => [entry.id, entry.ok])).toEqual([
      ["sign-in", true],
      ["docs", true],
    ]);
    const docs = h.part(DOCS_PART.title);
    const [rule] = h.waiting(docs.id);
    // One rule, tied to the part, turned on without the captain: it runs once.
    expect(rule).toMatchObject({ state: "enabled", task: docs.id, spec: { kind: "event" } });
    expect(docs.gate).toEqual({
      kind: "at-time",
      reason: "the runtime library's release",
      ref: rule?.id,
    });
    expect(h.part(GUARD_PART.title).startedAt).not.toBeNull();
    expect(docs.startedAt).toBeNull();
    expect(queueWaitOf(docs, [], [])?.line).toMatch(
      /^Waiting for the runtime library's release · since /,
    );
    expect(h.part(SIGN_IN_PART.title).intent?.constraints).toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining("the outside event: the runtime library's release"),
      }),
    );

    await h.supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(h.part(DOCS_PART.title).startedAt).toBeNull();

    await h.ship();
    // The event lifted both waits; the docs part needs nothing else, and the sign-in still needs the guard merged.
    expect(h.part(DOCS_PART.title).gate).toBeNull();
    expect(h.part(DOCS_PART.title).startedAt).not.toBeNull();
    expect(h.part(SIGN_IN_PART.title).gate).toBeNull();
    expect(h.part(SIGN_IN_PART.title).startedAt).toBeNull();
    expect(h.waiting(docs.id)).toEqual([]);
  });

  // The plan card's strip names a part's outside event, so a part waiting only for it no longer
  // reads "Starts when you approve this plan" (the gap INF-7360's builder found); the test above
  // shows the parts start at exactly these moments.
  it("is named on the plan card's strip among the part's waits, never as a start at approval", async () => {
    const h = await withAutomation([GUARD_PART, SIGN_IN_PART, DOCS_PART]);
    expect(lines(strip(h.plan.body)).slice(1)).toEqual([
      "Starts when you approve this plan",
      "Starts after all of these:",
      "part 1 merges",
      "the runtime library's release arrives",
      "Starts after the runtime library's release arrives",
    ]);
    // The same facts in another language, as the Mac and the phone word them.
    expect(lines(inLanguage("de", () => wordSaidMarks(strip(h.plan.body)))).slice(4)).toEqual([
      "the runtime library's release da ist",
      "Startet, sobald the runtime library's release da ist",
    ]);
  });

  it("refuses a plan card whose part waits for an event Automation cannot watch", async () => {
    const h = await withAutomation([GUARD_PART]);
    await expect(
      h.planCard({
        parts: [
          {
            ...DOCS_PART,
            waits_for: { integration: "nowhere", event: "anything", why: "something" },
          },
        ],
        required_actions: [],
      }),
    ).rejects.toThrow("part docs waits for anything from nowhere, which cannot be watched");
  });

  it("files a part without its event when the approval's words clear it, and a dropped part's event goes with it", async () => {
    const h = await withAutomation([GUARD_PART, SIGN_IN_PART, DOCS_PART]);
    const started = h.supervisor.startPlan(h.taskId, {
      changes: [
        { id: "docs", waits_for: null },
        { id: "sign-in", drop: true },
      ],
    });
    if ("refused" in started) throw new Error(started.refused);
    await tick();
    expect(started.left).toEqual([
      {
        id: "sign-in",
        why: "dropped by the approval's words; its wait for the runtime library's release is not handed on",
      },
    ]);
    const docs = h.part(DOCS_PART.title);
    expect(docs.gate).toBeNull();
    expect(h.waiting(docs.id)).toEqual([]);
    expect(docs.startedAt).not.toBeNull();
  });

  it("lifts on the first mate's hold null, taking its rule away", async () => {
    const h = await withAutomation([DOCS_PART]);
    h.supervisor.startPlan(h.taskId);
    const docs = h.part(DOCS_PART.title);
    expect(h.waiting(docs.id)).toHaveLength(1);
    const lifted = await h.supervisor.holdRules.hold(docs.id, null);
    expect(lifted).toEqual({
      ok: true,
      text: `Lifted ${docs.key}'s wait for the runtime library's release; it starts once its other waits clear.`,
    });
    expect(h.part(DOCS_PART.title).gate).toBeNull();
    expect(h.waiting(docs.id)).toEqual([]);
    expect(h.unwatchedWakes()).toEqual([]);
  });

  // The captain's choice on the review of this part: when a waiting part's rule is deleted,
  // "Tell the first mate, who restores the rule or asks you".
  it("tells the first mate once when its rule is deleted, and watches again on hold with on_event", async () => {
    const h = await withAutomation([DOCS_PART]);
    h.supervisor.startPlan(h.taskId);
    const docs = h.part(DOCS_PART.title);
    const [rule] = h.waiting(docs.id);
    if (!rule) throw new Error("no rule watches for the part's event");
    h.scheduler.cancel(rule.id);
    // Its words are pinned with the other start wakes' (wakes.words.firstmate.starts.test.ts).
    expect(h.unwatchedWakes()).toHaveLength(1);
    expect(h.unwatchedWakes()[0]).toContain(`unstarted part ${docs.id} ${docs.key}`);
    expect(h.unwatchedWakes()[0]).toContain(
      `watching for ${TASK_CLOSED_EVENT} from ${TASK_EVENTS_ID} (task ${h.release.key}) is gone`,
    );
    expect(h.part(DOCS_PART.title).startedAt).toBeNull();

    const watched = await h.supervisor.holdRules.hold(docs.id, {
      until: Date.now() + 3_600_000,
      reason: "the runtime library's 1.8.0 release",
      onEvent: h.watched,
    });
    expect(watched.ok).toBe(true);
    const [again] = h.waiting(docs.id);
    // The restored watch names what the part now waits for, which its row reads after Waiting for.
    expect(h.part(DOCS_PART.title).gate).toEqual({
      kind: "at-time",
      reason: "the runtime library's 1.8.0 release",
      ref: again?.id,
    });
    expect(h.unwatchedWakes()).toHaveLength(1);
    await h.ship();
    expect(h.part(DOCS_PART.title).startedAt).not.toBeNull();
  });

  it("tells the first mate at the next start when an older build took its rule away", async () => {
    const h = await withAutomation([DOCS_PART]);
    h.supervisor.startPlan(h.taskId);
    const docs = h.part(DOCS_PART.title);
    const [rule] = h.waiting(docs.id);
    if (!rule) throw new Error("no rule watches for the part's event");
    // An older build's letGo cancels a rule tied to an unstarted task, which it never kept.
    h.store.delete(rule.id);
    // The next launch, in the app's order: Automation binds, then the first mate attaches its wakes.
    const next = reboot(
      { paths: h.paths, db: h.db, workspace: h.workspace },
      vi.fn(async () => fakeCrewmate()),
      { tasks: h.tasks, repos: h.repos },
    );
    const scheduler = new Scheduler({
      store: h.store,
      notify: vi.fn(),
      broadcastEvent: () => {},
      now: () => Date.now(),
      events: withTaskEvents(h.tasks),
      removed: (gone) => next.holdRules.ruleGone(gone),
    });
    next.holdRules.bindRules(scheduler);
    const wakes: WakeFacts[] = [];
    next.setFirstmateHooks({
      notifyOp: (wake) => {
        if (typeof wake !== "string") wakes.push(wake.facts);
      },
      notifyCaptainChoice: vi.fn(),
      retryConverse: vi.fn(),
    });
    await tick();
    expect(wakes.filter((facts) => facts.kind === "event-watch-gone")).toEqual([
      {
        kind: "event-watch-gone",
        task: { id: docs.id, key: docs.key, title: DOCS_PART.title },
        waitsFor: "the runtime library's release",
        watched: h.watched,
      },
    ]);
  });

  it("takes its rule away when the part is dropped before the event comes", async () => {
    const h = await withAutomation([DOCS_PART]);
    h.supervisor.startPlan(h.taskId);
    const docs = h.part(DOCS_PART.title);
    h.supervisor.intake.dropTask(docs.id, { reason: "the captain dropped it" });
    expect(h.waiting(docs.id)).toEqual([]);
    expect(h.unwatchedWakes()).toEqual([]);
  });
});

describe("parts on a card that is not a plan's", () => {
  it("are refused on a task that ships a change", async () => {
    const crewmate = fakeCrewmate();
    const h = setup(crewmate);
    await h.supervisor.intake.commission({
      title: "Add the sign-in guard",
      intent: intentOf("add the sign-in guard"),
    });
    await tick();
    const emitCard = bindTool(EMIT_CARD_TOOL, h.specs.at(-1) as CrewmateSpec);
    await expect(
      emitCard.run({
        title: "Which guard",
        body: "<p>Which guard should it be?</p>",
        actions: [
          { id: "strict", label: "Strict", default: true },
          { id: "loose", label: "Loose" },
        ],
        parts: [{ id: "guard", title: "Add the guard", goal: "Guard it.", needs: [] }],
      } as never),
    ).rejects.toThrow("parts are for an answer task's plan card");
  });
});
