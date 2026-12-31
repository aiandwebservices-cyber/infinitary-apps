import type { Card } from "@shared/cards";
import { COMMAND_IDS, isWindowCommand, type WindowCommandId } from "@shared/keyboard";
import { expect, it } from "vitest";
import { commandRefusal, type RefusalState, type WindowFacts } from "../commandRefusals";
import { litAmong } from "./cardListFilter";

/**
 * The rule issue #841's filter must keep (docs/renderer.md, "The list view"):
 * while words narrow the resting card list, a window command never acts on a
 * card the filter hides. The first check covers every list of up to
 * `MOST_ROWS` rows, every set of them the words leave, and every move of the
 * lit row, by a key, a card leaving or one arriving; the second covers every
 * command for a card, a task or its browser.
 */

const MOST_ROWS = 7;

/** The next shown row a person sees going `dir` from `at`, counted row by row. */
function nextShown(shown: ReadonlySet<number>, at: number, dir: 1 | -1, count: number): number {
  let row = at;
  do row = (row + dir + count) % count;
  while (!shown.has(row));
  return row;
}

it("lights a row the filter shows after every move, the next one the way a page key went", () => {
  let moves = 0;
  for (let count = 1; count <= MOST_ROWS; count += 1) {
    const rows = Array.from({ length: count }, (_row, index) => index);
    for (let kept = 0; kept < 2 ** count; kept += 1) {
      const shown = rows.filter((row) => kept & (1 << row));
      const told = `${count} rows, showing ${shown.join(" ") || "none"}`;
      for (const from of rows)
        for (const lit of rows) {
          moves += 1;
          const to = litAmong(shown, lit, from, count);
          const right = shown.length === 0 ? to === null : to !== null && shown.includes(to);
          if (!right || (shown.includes(lit) && to !== lit))
            expect.fail(`${told}: ${from} to ${lit} lit ${to}`);
        }
      for (const from of shown)
        for (const dir of [1, -1] as const)
          expect(
            litAmong(shown, (from + dir + count) % count, from, count),
            `${told}: a page key from ${from} going ${dir}`,
          ).toBe(nextShown(new Set(shown), from, dir, count));
    }
  }
  // 2ⁿ sets of rows, each with n² moves, for 1 to 7 rows.
  expect(moves).toBe(9_722);
});

const card = (id: string): Card => ({
  id,
  author: "crewmate",
  taskId: `task-${id}`,
  priority: 10,
  title: id,
  meta: "crewmate",
  body: "",
  actions: [
    { id: "yes", label: "Approve", default: true },
    { id: "no", label: "Not now" },
    { id: "later", label: "Later" },
    { id: "ask", label: "Ask" },
  ],
  status: "ready",
  createdAt: 1,
});

const LIST: RefusalState = {
  view: "home",
  recording: false,
  pickingDictationKey: false,
  recordingKeys: false,
  firstRun: null,
  commandSearchOpen: false,
  cards: [card("a"), card("b")],
  cardIndex: 0,
  unreadCardIds: ["b"],
  heldBackCardIds: [],
  records: [],
  threads: {},
  releaseNotes: null,
  thisMac: null,
  devicesShown: true,
  secretsShown: true,
  secretsSitesOnly: false,
  secretsCrewOff: false,
  callsShown: true,
  pendingCardActions: {},
  lastTurn: null,
};

/** A window whose selected card offers everything a card can. */
const OFFERS: WindowFacts = {
  dialogOpen: false,
  listFilter: true,
  cardFinding: true,
  cardBodyShown: true,
  threadJump: true,
  soundStrip: true,
  captureAllow: true,
  captureNotNow: true,
  captureOn: true,
  taskMove: true,
  taskSwitchModel: true,
  taskCloseDone: true,
  taskEditTags: true,
  cardsReviewModel: true,
  cardsBroughtOver: true,
  cardsBuildSettings: true,
  browserControl: true,
  browserPage: true,
  browserAddress: true,
  browserCard: true,
  answerDoneReady: true,
  shareVersionReady: true,
  shareReady: true,
  linkInputReady: true,
  declineReady: true,
};

it("refuses every command that would act on a card the filter hides", () => {
  const forCards = COMMAND_IDS.filter(
    (id): id is WindowCommandId => isWindowCommand(id) && /^(cards|task|browser|focus)\./.test(id),
  );
  const runs = (facts: WindowFacts, listFilterLit?: string | null) =>
    forCards.filter((id) => commandRefusal(id, { ...LIST, listFilterLit }, facts) === null);

  const drawn = runs(OFFERS);
  for (const id of [
    "cards.done",
    "cards.minimize",
    "cards.minimize-all",
    "cards.choice-1",
    "task.close-done",
  ] as const)
    expect(drawn, "the list offers it while no words narrow it").toContain(id);

  // What is left moves the light, opens a list, reaches the message box, or stops a camera.
  const narrowed = { ...OFFERS, listNarrowed: true };
  for (const lit of [null, "b"])
    expect(runs(narrowed, lit).sort(), `the selection is a, the row lit ${lit}`).toEqual([
      "cards.capture-stop",
      "cards.find",
      "cards.find-or-task",
      "cards.go-to",
      "cards.next",
      "cards.next-new",
      "cards.previous",
      "cards.view",
      "focus.main-message",
    ]);
  expect(runs(narrowed, "a")).toEqual(drawn.filter((id) => id !== "cards.minimize-all"));
});
