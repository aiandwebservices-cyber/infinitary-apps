import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ASKED_LABELS } from "../../src/renderer/src/cards/askedWords";
import { cardPageScript } from "../../src/shared/cardPdfPageRead";
import * as m from "../../src/shared/i18n/messages.generated";
import { fakeBridge } from "./bridge";
import { seededHome } from "./freshHome";
import { answerStack, cardLeave, shownEntry, stageAtRest } from "./stack";
import { openSize, openWindow } from "./window";

/**
 * Download as PDF reads the card's head and asked row from the window's page
 * as text (docs/card-authoring.md, "The card as a PDF"): the kind chip, and
 * the asked row's own heading apart from its words, so the printed copy says
 * "Run by an automation" on an automation's card and never "You asked" over
 * a heading that already says so. The script is the one the host runs.
 */

const SHORT_ASK = "what does the port flag do?";
const SHORT_TITLE = "It picks the port the app listens on";
const AUTOMATION = { name: "Nightly product audit", title: "Three packages have newer versions" };
// Cards of the seed's own that this test does not open.
const OTHERS = {
  long: {
    ask: "did the stack order change?",
    title: "Yes: a card you replied under keeps its place",
  },
  click: {
    card: "Plan for clearer cards",
    choice: "File the picked improvements",
    written: "later",
    title: "Filed the picked card improvements",
  },
  from: { parent: "Cut tonight's alpha", title: "The slow journey now waits on its own signal" },
};

type Read = {
  chrome: { kind: string; askedLabel: string; asked: string; title: string };
};

/** The card on the stage, read as the host reads it. */
function readShownCard(id: string): Read {
  const card = shownEntry()?.querySelector("[data-response-card]");
  if (!card) throw new Error("no card is shown");
  card.setAttribute("data-card-pdf-source", id);
  try {
    return new Function(`return ${cardPageScript(id)}`)() as Read;
  } finally {
    card.removeAttribute("data-card-pdf-source");
  }
}

test("the page read names a card's kind, and keeps the asked heading apart from its words", async () => {
  const home = await seededHome({
    short: { ask: SHORT_ASK, title: SHORT_TITLE },
    automation: AUTOMATION,
    ...OTHERS,
  });
  const bridge = fakeBridge(home);
  answerStack(bridge, home);
  await openSize();
  await openWindow(bridge);

  await expect.element(page.getByRole("region", { name: SHORT_TITLE, exact: true })).toBeVisible();
  await stageAtRest();
  const asked = readShownCard("pdf-read-asked").chrome;
  expect(asked.title).toBe(SHORT_TITLE);
  // The chip draws its word in capitals, which the read keeps.
  expect(asked.kind.toLowerCase()).toBe(m.uiCardKindNote().toLowerCase());
  expect(asked.askedLabel).toMatch(new RegExp(`^${ASKED_LABELS.asked} · `));
  expect(asked.asked).toBe(SHORT_ASK);
  // The seed's second card comes up before the automation's.
  await userEvent.click(cardLeave());
  await expect
    .element(page.getByRole("region", { name: OTHERS.long.title, exact: true }))
    .toBeVisible();
  await stageAtRest();
  await userEvent.click(cardLeave());

  await expect
    .element(page.getByRole("region", { name: AUTOMATION.title, exact: true }))
    .toBeVisible();
  await stageAtRest();
  const automation = readShownCard("pdf-read-automation").chrome;
  expect(automation.askedLabel).toMatch(new RegExp(`^${ASKED_LABELS.automation} · `));
  expect(automation.asked).toBe(AUTOMATION.name);
  expect([...new Set(bridge.unanswered)]).toEqual([]);
});
