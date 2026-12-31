import { expect, type Page, test } from "@playwright/test";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { seedTask } from "../../src/core/tasks/seedTask";
import { TaskService } from "../../src/core/tasks/taskService";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import { conversation, conversationTile, conversationView } from "./lastTurn";
import { launchApp, shippedChromiumEntry } from "./launch";
import { resizeWindow } from "./layout";
import { promptInput } from "./prompt";
import { expectNoCard, pager, shownCard, stageAtRest } from "./stack";
import { MAC_ONLY_TAG } from "./tags";
import { focusOn, pressWindowKey, regionAfter, runFromSearch, typeInto } from "./windowKeys";

// The card list view (the captain's ask: "switch between the stack view and
// the list view ... jump straight to a card i want to handle - once i dealt
// with that card, it comes back to the list view"), through the window's own
// controls and keys: open a row, go back, handle a card, and the list again.

const seeds = [
  { id: "list-1", task: "Write the setup guide", title: "Approve the outline for the setup guide" },
  {
    id: "list-2",
    task: "Plan the payments work",
    title: "Which payment methods should the first release take?",
  },
  { id: "list-3", task: "Fix the rate limit on search", title: "Ship the rate limit fix today?" },
  { id: "list-4", task: "Measure search speed", title: "Publish the search speed measurements?" },
  { id: "list-5", task: "Update the docs site", title: "The docs site is updated", note: true },
] as const;

const list = (page: Page) => page.locator("[data-card-list-resting]");
const rows = (page: Page) => list(page).getByRole("option");
const litRow = (page: Page) => list(page).locator('[role="option"][aria-selected="true"]');
/** A segment of the view switch beside the pager; `litView` names the lit one. */
const viewSwitch = (page: Page, to: "list" | "stack" | "conversation") =>
  page.locator(`[data-card-view-switch] [data-card-view="${to}"] button`);
const litView = (page: Page) => page.locator("[data-card-view-switch] [data-lit]");

type SeedRow = {
  readonly id: string;
  readonly task: string;
  readonly title: string;
  readonly note?: true;
  readonly firstmate?: true;
};

function seed(userDataDir: string, items: readonly SeedRow[] = seeds): void {
  const db = openDatabase(userDataDir);
  const tasks = new TaskService({ db, strict: true });
  const cards = new CardStore(db);
  items.forEach((row, index) => {
    const from = row.firstmate
      ? ({ author: "firstmate", meta: "firstmate" } as const)
      : ({
          author: "crewmate",
          meta: "crewmate",
          taskId: seedTask(tasks, { id: `task-${row.id}`, title: row.task, status: "idle" }).id,
        } as const);
    cards.upsert({
      id: row.id,
      title: row.title,
      body: `<p>${row.title}</p>`,
      ...from,
      priority: 20,
      status: "ready",
      // A note offers only its acknowledgement.
      actions: row.note
        ? []
        : [
            { id: "yes", label: "Approve", default: true },
            { id: "no", label: "Not now" },
          ],
      createdAt: Date.now() - (items.length - index) * 600_000,
    });
  });
  db.close();
}

// biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
test("the card list opens a card, goes back, and returns once the card is handled", async ({}) => {
  const userDataDir = scratchDir("infinitary-card-list-");
  seed(userDataDir);
  const first = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { page } = first;
    await expect(shownCard(page, seeds[0].title)).toBeVisible();
    // The first card counts as seen only once it has rested in view; until
    // then it is still new, and a card that leaves brings up the first new one.
    await expect(page.locator("[data-card-new]")).toHaveText("4 new");

    // List shows every card as a row, in the pager's order.
    await viewSwitch(page, "list").click();
    await expect(rows(page)).toHaveText(seeds.map((row) => new RegExp(literal(row.title))));
    await expect(shownCard(page, seeds[0].title)).toHaveCount(0);
    await expect(page.locator("[data-card-list-count]")).toHaveText("5 cards");

    // A row press opens its card in front of the list; Esc goes back with that row lit.
    await rows(page).nth(1).click();
    await expect(shownCard(page, seeds[1].title)).toBeVisible();
    await expect(litView(page)).toHaveAttribute("data-card-view", "stack");
    await page.keyboard.press("Escape");
    await expect(litRow(page)).toContainText(seeds[1].title);

    // From the keyboard alone: the list holds focus, ↓ lights the third row,
    // ↑ the second again, and Enter opens it.
    await expect(list(page).getByRole("listbox")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(litRow(page)).toContainText(seeds[2].title);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(shownCard(page, seeds[1].title)).toBeVisible();

    // Handling the card brings the list back, one row fewer, the next row lit.
    await shownCard(page, seeds[1].title)
      .locator("[data-card-actions] button", { hasText: "Approve" })
      .click();
    await expectNoCard(page, seeds[1].title);
    await expect(rows(page)).toHaveCount(4);
    await expect(litRow(page)).toContainText(seeds[2].title);

    // A row's quick actions act on it without opening it, though the row's
    // faded time lies over them, and the list stays at rest on its lit row:
    // Put aside folds the row away at the foot, a note's check ends it.
    const row = (title: string) => rows(page).filter({ hasText: title });
    // Pressed once shown in full, as a person presses them: while they fade
    // in they draw above the time and hide what this step guards.
    const hoverShown = async (title: string) => {
      await row(title).hover();
      await expect(row(title).locator("[data-list-row-quick]")).toHaveCSS("opacity", "1");
    };
    await hoverShown(seeds[3].title);
    await row(seeds[3].title).locator("[data-list-put-aside]").click();
    await expect(rows(page)).toHaveCount(3);
    await expect(list(page).locator("[data-card-list-aside]")).toContainText(
      m.uiCardListAside({ count: 1 }),
    );
    await hoverShown(seeds[4].title);
    await row(seeds[4].title).locator("[data-answer-done-control]").click();
    await expect(rows(page)).toHaveCount(2);
    await expect(list(page)).toBeVisible();
    await expect(litRow(page)).toContainText(seeds[2].title);
  } finally {
    await first.close();
  }

  // The view is kept: the app opens in the list again.
  const second = await launchApp({ userDataDir, withMockProvider: true });
  try {
    await expect(rows(second.page)).toHaveCount(2);
    // The resting list is the window's card part: F6 from the message box reaches it.
    await promptInput(second.page).click();
    let at: string | null = "main-message";
    for (let i = 0; i < 6 && at !== "card"; i++)
      at = await regionAfter(second.app, second.page, at, "F6");
    expect(at).toBe("card");
    await expect(list(second.page).getByRole("listbox")).toBeFocused();

    // The title bar's minus puts every card aside, clearing the stage, and
    // ⌥⇧⌘M brings every put-aside card back into the list (INF-9496).
    await expect(list(second.page).locator("[data-card-list-title]")).toHaveText(
      m.uiCardListTitle(),
    );
    await list(second.page).locator("[data-card-list-put-all-aside]").click();
    await expect(list(second.page)).toHaveCount(0);
    await expect(promptInput(second.page)).toBeFocused();
    await expect
      .poll(() =>
        second.page.evaluate(async () =>
          Object.fromEntries(
            (await window.infinitary.cards.list()).map((card) => [
              card.id,
              card.minimized === true,
            ]),
          ),
        ),
      )
      .toEqual({ "list-1": true, "list-3": true, "list-4": true });
    await pressWindowKey(second.app, "m", ["meta", "alt", "shift"]);
    await expect(list(second.page)).toBeVisible();
    await expect(rows(second.page)).toHaveCount(3);

    await viewSwitch(second.page, "stack").click();
    await expect(list(second.page)).toHaveCount(0);
  } finally {
    await second.close();
  }
});

// The filter beside Open cards (issue #841, "let users search" the open cards;
// docs/renderer.md, "The list view"), from the window's own keys to the core's
// cards: letters leave the cards whose title, key, sender or kind holds them,
// put aside ones too, and a card they hide is out of every card key's reach.
// biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
test("the card list narrows to the words typed, and no key acts on a card they hide", async ({}) => {
  const userDataDir = scratchDir("infinitary-card-list-filter-");
  const firstmate = {
    id: "list-6",
    task: "",
    title: "Two reviews ended today",
    note: true,
    firstmate: true,
  } as const;
  seed(userDataDir, [...seeds, firstmate]);
  const launched = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { app, page } = launched;
    const field = list(page).getByRole("combobox", { name: m.uiCardListFilter() });
    const count = list(page).locator("[data-card-list-filter-count]");
    const none = list(page).locator("[data-card-list-filter-none]");
    const fold = list(page).locator("[data-card-list-aside] > button");
    const putAllAside = list(page).locator("[data-card-list-put-all-aside]");
    const putAside = () =>
      page.evaluate(async () =>
        (await window.infinitary.cards.list()).flatMap((card) => (card.minimized ? [card.id] : [])),
      );
    /** Where the list's box, its filter and its first title start, the box's height and the filter's width. */
    const places = () =>
      list(page).evaluate((drawn) => {
        const at = (part: string) => drawn.querySelector(part)?.getBoundingClientRect();
        const surface = at("[data-card-list-surface]");
        const box = at("[data-card-list-filter-box]");
        return [
          surface?.top,
          surface?.height,
          box?.left,
          box?.top,
          box?.width,
          at("[data-list-row-title]")?.left,
        ];
      });

    // On an open card Find stays the card's own.
    await expect(shownCard(page, seeds[0].title)).toBeVisible();
    await pressWindowKey(app, "f", ["meta"]);
    await expect(shownCard(page, seeds[0].title).locator("[data-card-find-field]")).toBeFocused();
    await page.keyboard.press("Escape");

    // On the list the same key goes to the filter, and what is typed narrows it in place.
    await viewSwitch(page, "list").click();
    await expect(rows(page)).toHaveCount(6);
    await stageAtRest(page);
    const whole = await places();
    const key = await rows(page).nth(2).locator("[data-list-row-key]").innerText();
    await pressWindowKey(app, "f", ["meta"]);
    await expect(field).toBeFocused();
    for (const [words, titles] of [
      ["fix ship", [seeds[2].title]],
      [key.toLowerCase(), [seeds[2].title]],
      ["first mate", [firstmate.title]],
      ["note", [seeds[4].title, firstmate.title]],
      ["crew note", [seeds[4].title]],
    ] as const) {
      await field.fill(words);
      await expect(rows(page)).toHaveText(titles.map((title) => new RegExp(literal(title))));
      await expect(count).toHaveText(`${titles.length} of 6`);
      expect(await places(), `the list stays in place at "${words}"`).toEqual(whole);
    }
    await field.fill("zzz");
    await expect(none).toHaveText(m.uiCardListFilterNone({ words: "zzz" }));
    await expect(rows(page)).toHaveCount(0);
    await list(page).locator("[data-card-list-filter-clear]").click();
    await expect(rows(page)).toHaveCount(6);
    await expect(field).toBeFocused();

    // The arrows and the page key go round the matches alone, past the rows
    // hidden between them; Enter opens the lit one and the list comes back whole.
    await typeInto(field, "first");
    await expect(rows(page)).toHaveCount(2);
    await expect(litRow(page)).toContainText(seeds[1].title);
    await page.keyboard.press("ArrowDown");
    await expect(litRow(page)).toContainText(firstmate.title);
    await pressWindowKey(app, "]", ["meta", "shift"]);
    await expect(litRow(page)).toContainText(seeds[1].title);
    await page.keyboard.press("Enter");
    await expect(shownCard(page, seeds[1].title)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(rows(page)).toHaveCount(6);
    await expect(field).toHaveValue("");

    // Put card aside's key reaches the lit match, and nothing once no waiting
    // card matches: the last press would otherwise put a hidden card aside, as
    // the key that puts every card aside would before it.
    await pressWindowKey(app, "f", ["meta"]);
    await typeInto(field, "search");
    await expect(litRow(page)).toContainText(seeds[3].title);
    await expect(putAllAside).toHaveCount(0);
    await pressWindowKey(app, "m", ["meta", "alt", "shift"]);
    await pressWindowKey(app, "m", ["meta", "shift"]);
    await expect(none).toHaveText(m.uiCardListFilterAside());
    await expect(litRow(page)).toContainText(seeds[3].title);
    await pressWindowKey(app, "m", ["meta", "shift"]);

    // One Esc clears the words, with the fold closed as it was, and the next goes to the rows.
    await page.keyboard.press("Escape");
    await expect(rows(page)).toHaveCount(5);
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(putAllAside).toBeVisible();
    expect(await putAside()).toEqual([seeds[3].id]);
    await page.keyboard.press("Escape");
    await expect(list(page).getByRole("listbox")).toBeFocused();

    // A card put aside is found with the fold closed, and Enter brings it back in front.
    await pressWindowKey(app, "f", ["meta"]);
    await typeInto(field, "search");
    await expect(litRow(page)).toContainText(seeds[3].title);
    await page.keyboard.press("Enter");
    await expect(shownCard(page, seeds[3].title)).toBeVisible();
    await expect.poll(putAside).toEqual([]);

    // In a column beside the card, typing leaves the card being read with no
    // row lit in its place, and the first ↓ goes to the only match.
    await resizeWindow(app, page, { width: 1920, height: 1040 });
    const beside = page.locator('[data-view-column="list"]');
    const besideLit = beside.locator('[role="option"][aria-selected="true"]');
    await expect(besideLit).toContainText(seeds[3].title);
    await beside.getByRole("combobox").fill("first mate");
    await expect(beside.getByRole("option")).toHaveCount(1);
    await expect(besideLit).toHaveCount(0);
    await expect(shownCard(page, seeds[3].title)).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(besideLit).toContainText(firstmate.title);
    await expect(shownCard(page, firstmate.title)).toBeVisible();
  } finally {
    await launched.close();
  }
});

// The captain's report (INF-9431/INF-9432): using a row's hover button to put
// aside or close a row shifts the next row under the stationary pointer, and
// its hover buttons must appear immediately without leaving and re-entering.
// Runs with Chromium's shipped BoundaryEventDispatchTracksNodeRemoval enabled,
// which Playwright's Electron launcher otherwise turns off.
// biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
test("a row that shifts under the stationary pointer shows its hover buttons immediately", async ({}) => {
  const userDataDir = scratchDir("infinitary-card-list-hover-");
  const hoverSeeds = [seeds[0], seeds[4], seeds[1], seeds[2], seeds[3]] as const;
  seed(userDataDir, hoverSeeds);
  const launched = await launchApp({
    userDataDir,
    withMockProvider: true,
    entry: shippedChromiumEntry(),
  });
  try {
    const { page } = launched;
    await expect(shownCard(page, hoverSeeds[0].title)).toBeVisible();
    await viewSwitch(page, "list").click();
    await expect(rows(page)).toHaveCount(5);
    // The list slides in from the left; the pointer aims at its buttons once it rests.
    await stageAtRest(page);

    const row = (id: string) => list(page).locator(`[data-list-row-id="${id}"]`);
    const quick = (id: string) => row(id).locator("[data-list-row-quick]");
    const time = (id: string) => row(id).locator("[data-list-row-time]");

    // Put aside row 1 without moving the pointer; the note (list-5) slides under it.
    const minus = row("list-1").locator("[data-list-put-aside]");
    const minusBox = await minus.boundingBox();
    if (!minusBox) throw new Error("missing put-aside button bounds");
    const mx = minusBox.x + minusBox.width / 2;
    const my = minusBox.y + minusBox.height / 2;
    await page.mouse.move(mx - 120, my, { steps: 2 });
    await page.mouse.move(mx, my, { steps: 4 });
    await expect(quick("list-1")).toHaveCSS("opacity", "1");
    await page.mouse.down();
    await page.mouse.up();

    await expect(rows(page)).toHaveCount(4);
    await expect(quick("list-5")).toHaveCSS("opacity", "1");
    await expect(time("list-5")).toHaveCSS("opacity", "0");

    // Close the shifted-in note with its check button without moving; list-2 slides under it.
    const check = row("list-5").locator("[data-answer-done-control]");
    const checkBox = await check.boundingBox();
    if (!checkBox) throw new Error("missing note done button bounds");
    const cx = checkBox.x + checkBox.width / 2;
    const cy = checkBox.y + checkBox.height / 2;
    await page.mouse.move(cx, cy, { steps: 4 });
    await expect(quick("list-5")).toHaveCSS("opacity", "1");
    await page.mouse.down();
    await page.mouse.up();

    await expect(rows(page)).toHaveCount(3);
    await expect(quick("list-2")).toHaveCSS("opacity", "1");
    await expect(time("list-2")).toHaveCSS("opacity", "0");
  } finally {
    await launched.close();
  }
});

// INF-10197's approved plan: the conversation is a third view beside the list
// and the stack; the switch lights where you are, ⌥⌘← and ⌥⌘→ walk the row,
// the pager counts cards only, and Esc returns the way you came.
// biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
test("the view commands walk list, stack and conversation, and Esc returns the way you came", async ({}) => {
  const userDataDir = scratchDir("infinitary-center-views-");
  seed(userDataDir);
  const launched = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { app, page } = launched;
    // Approving the first card gives the strip a round, which the conversation then holds.
    await shownCard(page, seeds[0].title)
      .locator("[data-card-actions] button", { hasText: "Approve" })
      .click();
    await expectNoCard(page, seeds[0].title);
    const front = seeds[1].title;
    const waiting = seeds.length - 1;
    await expect(shownCard(page, front)).toBeVisible();
    await expect(page.locator("[data-last-turn]")).toHaveCount(1);
    await expect(litView(page)).toHaveAttribute("data-card-view", "stack");
    await expect(page.locator("[data-card-view-switch] [data-card-view]")).toHaveCount(3);

    const step = (direction: "left" | "right") => runFromSearch(app, page, `views.${direction}`);
    await step("left");
    await expect(litView(page)).toHaveAttribute("data-card-view", "list");
    await expect(rows(page)).toHaveCount(waiting);
    await step("left");
    await expect(litView(page)).toHaveAttribute("data-card-view", "list");
    await step("right");
    await expect(litView(page)).toHaveAttribute("data-card-view", "stack");
    await expect(shownCard(page, front)).toBeVisible();
    await step("right");
    await expect(litView(page)).toHaveAttribute("data-card-view", "conversation");
    await expect(conversation(page)).toBeVisible();
    await expect(shownCard(page, front)).toHaveCount(0);
    // The conversation is no entry of the stack: the pager still counts the four cards.
    await expect(pager(page, waiting)).toBeVisible();
    await expect(page.locator("[data-card-list-count]")).toHaveText(`${waiting} cards`);
    // The strip above the message box hides while the conversation holds its rounds.
    await expect(page.locator("[data-last-turn]")).toHaveCount(0);
    await step("right");
    await expect(litView(page)).toHaveAttribute("data-card-view", "conversation");

    // The Stack segment goes back to the stack's own card, which slides in
    // from the left as the conversation leaves to the right (the approved
    // motion: "Slide sideways between views; a card still comes forward").
    await stageAtRest(page);
    await page.evaluate(() => {
      const played: { entry: string | null; from: string }[] = [];
      (window as unknown as { stageMoves: typeof played }).stageMoves = played;
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (this: Element, frames, options) {
        const first = Array.isArray(frames) ? frames[0] : undefined;
        played.push({
          entry: this.getAttribute("data-stage-entry"),
          from: String(first?.transform ?? ""),
        });
        return animate.call(this, frames, options);
      };
    });
    await viewSwitch(page, "stack").click();
    await expect(conversation(page)).toHaveCount(0);
    await expect(shownCard(page, front)).toBeVisible();
    await stageAtRest(page);
    const played = await page.evaluate(
      () =>
        (window as unknown as { stageMoves: { entry: string | null; from: string }[] }).stageMoves,
    );
    expect(played).toContainEqual({
      entry: "shown",
      from: expect.stringMatching(/^translateX\(-\d/),
    });

    // From the keyboard in the conversation's Cards view: ↓ moves between tiles, Enter
    // opens the lit tile's card in front, and Esc brings the conversation back as it stood.
    await viewSwitch(page, "conversation").click();
    await conversationView(page, m.shellConversationCards()).click();
    await expect(conversation(page)).toHaveAttribute("data-conversation", "cards");
    // Four waiting tiles, then the approved one.
    await expect(conversationTile(page)).toHaveCount(seeds.length);
    await focusOn(conversationTile(page).first());
    await page.keyboard.press("ArrowDown");
    const second = conversationTile(page).nth(1);
    await expect(second).toBeFocused();
    const secondId = await second.getAttribute("data-conversation-card");
    const title = seeds.find((row) => row.id === secondId)?.title ?? "";
    await page.keyboard.press("Enter");
    await expect(shownCard(page, title)).toBeVisible();
    await expect(conversation(page)).toHaveCount(0);
    await expect(litView(page)).toHaveAttribute("data-card-view", "stack");
    await stageAtRest(page);
    await page.keyboard.press("Escape");
    await expect(conversation(page)).toHaveAttribute("data-conversation", "cards");
    await expect(litView(page)).toHaveAttribute("data-card-view", "conversation");

    // Esc in the conversation closes it onto the view it stood over, here the stack.
    await stageAtRest(page);
    await page.keyboard.press("Escape");
    await expect(conversation(page)).toHaveCount(0);
    await expect(litView(page)).toHaveAttribute("data-card-view", "stack");
    await expect(page.locator("[data-last-turn]")).toHaveCount(1);
  } finally {
    await launched.close();
  }
});

test("the Mac’s default view shortcuts reach all three views", { tag: MAC_ONLY_TAG }, async () => {
  test.skip(process.platform !== "darwin", "Ctrl+Alt+Arrow belongs to the desktop on Ctrl systems");
  const userDataDir = scratchDir("infinitary-center-view-shortcuts-");
  seed(userDataDir);
  const launched = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { app, page } = launched;
    await expect(litView(page)).toHaveAttribute("data-card-view", "stack");
    await pressWindowKey(app, "Left", ["meta", "alt"]);
    await expect(litView(page)).toHaveAttribute("data-card-view", "list");
    await pressWindowKey(app, "Right", ["meta", "alt"]);
    await expect(litView(page)).toHaveAttribute("data-card-view", "stack");
    await pressWindowKey(app, "Right", ["meta", "alt"]);
    await expect(litView(page)).toHaveAttribute("data-card-view", "conversation");
  } finally {
    await launched.close();
  }
});

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
