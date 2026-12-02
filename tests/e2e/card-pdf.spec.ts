import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { SMALLEST_WINDOW } from "../../src/shared/smallestWindow";
import { bodyIn } from "./frames";
import { launchApp } from "./launch";
import { resizeWindow } from "./layout";
import { readPdf, squash } from "./pdfText";
import {
  HOSTILE_CARD_FILE,
  HOSTILE_CARD_TITLE,
  HOSTILE_SENTINEL,
  PAST_CARD_FOLDED_WORDS,
  PAST_CARD_ID,
  PAST_CARD_TITLE,
  PAST_CARD_WORDS,
  PDF_CARD_CANVAS_WORDS,
  PDF_CARD_FACTS_WORDS,
  PDF_CARD_FILE,
  PDF_CARD_FOLDED_WORDS,
  PDF_CARD_ID,
  PDF_CARD_REPLY_WORDS,
  PDF_CARD_SVG_WORDS,
  PDF_CARD_TABLE_LAST_COLUMN,
  PDF_CARD_THREAD_WORDS,
  PDF_CARD_TITLE,
  seedCardPdfCards,
} from "./scenarios/cardPdfCards";
import { showCard, shownEntry, stageAtRest } from "./stack";
import { setThemeViaSettings } from "./theme";
import { pressWindowKey } from "./windowKeys";

/**
 * Download as PDF (the captain's ask: "add some kind of download pdf button
 * to these infinitary cards ... downloads save and review"; docs/card-authoring.md,
 * "The card as a PDF"). A card's corner holds a button, and ⌘P / Ctrl+P does
 * the same, that saves the shown card - live or past - as a searchable,
 * paginated PDF straight into this computer's Downloads, with an Open beside
 * its name. The PDF holds what the card shows even where the window clips,
 * folds or scrolls it: the head, the risk legend, the body's folded part,
 * the whole table, the page script's drawing, the facts strip and the
 * reply thread. A card that reaches for the network gets nothing from the
 * print, and one that cannot be saved says so.
 */

const pdfButton = (page: Page) => shownEntry(page).locator("[data-card-pdf]");
const pdfStatus = (page: Page) => shownEntry(page).locator("[data-card-pdf-status]");

/** Waits for the save to end, which may take a few seconds while the hidden window prints. */
async function untilSaveEnds(page: Page): Promise<string> {
  const ended = pdfStatus(page).and(page.locator(":not([data-card-pdf-status=saving])"));
  await expect(ended).toBeVisible({ timeout: 90_000 });
  return (await pdfStatus(page).getAttribute("data-card-pdf-status")) ?? "";
}

const pdfsIn = (folder: string) => readdirSync(folder).filter((name) => name.endsWith(".pdf"));

async function downloadsOf(app: Awaited<ReturnType<typeof launchApp>>["app"]): Promise<string> {
  return app.evaluate(({ app: electron }) => electron.getPath("downloads"));
}

test("saves the live card as a PDF with all of its content, from the corner button", async () => {
  const userDataDir = seedCardPdfCards();
  const { app, page, close } = await launchApp({ userDataDir, withMockProvider: true });
  try {
    await resizeWindow(app, page, { width: 1280, height: 900 });
    await showCard(page, PDF_CARD_TITLE);
    await stageAtRest(page);
    const downloads = await downloadsOf(app);
    expect(pdfsIn(downloads)).toEqual([]);
    await expect(pdfButton(page)).toHaveAccessibleName(new RegExp(m.uiCardPdf()));
    // The facts strip is a frame of its own above the foot, as a card that takes its task's facts draws it.
    await expect(
      bodyIn(shownEntry(page).locator("[data-card-facts]")).locator("[data-facts]"),
    ).toContainText(PDF_CARD_FACTS_WORDS);
    await pdfButton(page).click();
    expect(await untilSaveEnds(page)).toBe("saved");

    // Saved straight into Downloads, named for the card, with an Open beside it.
    const saved = pdfsIn(downloads);
    expect(saved).toEqual([PDF_CARD_FILE]);
    await expect(pdfStatus(page)).toContainText(PDF_CARD_FILE);
    await expect(pdfStatus(page).getByRole("button", { name: m.cardFileOpen() })).toBeVisible();

    const pdf = readPdf(readFileSync(join(downloads, saved[0] ?? "")));
    const text = squash(pdf.pages.join("\n"));
    expect(pdf.title).toBe(PDF_CARD_TITLE);
    expect(pdf.pages.length).toBeGreaterThan(1);
    // The head, then the risk legend with each rating's reason.
    expect(text).toContain(squash(PDF_CARD_TITLE));
    expect(text).toContain(squash("first mate"));
    // The kind chip the card's head shows, as it shows it.
    const chip = await shownEntry(page).locator("[data-card-kind]").innerText();
    expect(chip.trim()).not.toBe("");
    expect(text).toContain(squash(chip));
    for (const words of [
      "Blast radius",
      "Only the card corner and one host module change.",
      "Sensitivity",
      "A hidden window renders untrusted card markup.",
    ])
      expect(text, words).toContain(squash(words));
    // What the window clips, folds or scrolls: the folded appendix, the table to its last row and column, the drawing the page script paints, the facts strip and the thread.
    for (const words of [
      PDF_CARD_FOLDED_WORDS,
      PDF_CARD_TABLE_LAST_COLUMN,
      PDF_CARD_SVG_WORDS,
      PDF_CARD_FACTS_WORDS,
      PDF_CARD_THREAD_WORDS,
      PDF_CARD_REPLY_WORDS,
    ])
      expect(text, words).toContain(squash(words));
    // The canvas has no text to search, so it travels as a picture.
    expect(pdf.images).toBeGreaterThanOrEqual(1);
    expect(text).not.toContain(squash(PDF_CARD_CANVAS_WORDS));
    // The window is dark, so the paper is its dark backdrop and not white.
    expect(
      pdf.firstFill?.every((channel) => channel < 60),
      String(pdf.firstFill),
    ).toBe(true);
  } finally {
    await close();
  }
});

test("saves a past card from the keyboard, and the PDF follows a light window", async () => {
  const userDataDir = seedCardPdfCards();
  const { app, page, close } = await launchApp({ userDataDir, withMockProvider: true });
  try {
    await resizeWindow(app, page, { width: 1280, height: 900 });
    await setThemeViaSettings(page, "light");
    await page.evaluate((id) => window.infinitary.cards.showPast(id), PAST_CARD_ID);
    await expect(page.locator(`[data-past-card="${PAST_CARD_ID}"]`)).toBeVisible();
    await stageAtRest(page);
    await pressWindowKey(app, "p", ["meta"]);
    expect(await untilSaveEnds(page)).toBe("saved");

    const downloads = await downloadsOf(app);
    const saved = pdfsIn(downloads);
    // Downloads names its files without the colon a title may hold.
    expect(saved).toEqual([`${PAST_CARD_TITLE.replace(":", "-")}.pdf`]);
    const pdf = readPdf(readFileSync(join(downloads, saved[0] ?? "")));
    const text = squash(pdf.pages.join("\n"));
    expect(text).toContain(squash(PAST_CARD_TITLE));
    expect(text).toContain(squash(PAST_CARD_WORDS));
    expect(text).toContain(squash(PAST_CARD_FOLDED_WORDS));
    // A light window prints on light paper.
    expect(
      pdf.firstFill?.every((channel) => channel > 200),
      String(pdf.firstFill),
    ).toBe(true);
  } finally {
    await close();
  }
});

test("prints a card that reaches for the network without any request leaving", async () => {
  const hits: string[] = [];
  const beacon: Server = createServer((request, response) => {
    hits.push(request.url ?? "");
    response.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  await new Promise<void>((done) => beacon.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(beacon.address() as AddressInfo).port}`;
  const userDataDir = seedCardPdfCards(origin);
  const { app, page, close } = await launchApp({ userDataDir, withMockProvider: true });
  try {
    await resizeWindow(app, page, { width: 1280, height: 900 });
    await showCard(page, HOSTILE_CARD_TITLE);
    await stageAtRest(page);
    // The card's own frame is fenced from the network; what is left to measure is the print's.
    const before = hits.length;
    await pdfButton(page).click();
    expect(await untilSaveEnds(page)).toBe("saved");
    // Give a request the print window would have made time to arrive.
    await page.waitForTimeout(1500);
    expect(hits.slice(before)).toEqual([]);

    const downloads = await downloadsOf(app);
    const saved = pdfsIn(downloads);
    expect(saved).toEqual([HOSTILE_CARD_FILE]);
    const pdf = readPdf(readFileSync(join(downloads, saved[0] ?? "")));
    const text = squash(pdf.pages.join("\n"));
    // The words print; the script's title change does not reach the file.
    expect(text).toContain(squash(HOSTILE_SENTINEL));
    expect(pdf.title).toBe(HOSTILE_CARD_TITLE);
  } finally {
    await close();
    await new Promise<void>((done) => beacon.close(() => done()));
  }
});

test("says so when the PDF cannot be saved, and saves again once it can", async () => {
  const userDataDir = seedCardPdfCards();
  const { app, page, close } = await launchApp({ userDataDir, withMockProvider: true });
  let downloads = "";
  try {
    await resizeWindow(app, page, SMALLEST_WINDOW);
    await showCard(page, PDF_CARD_TITLE);
    await stageAtRest(page);
    downloads = await downloadsOf(app);
    chmodSync(downloads, 0o500);
    await pdfButton(page).click();
    expect(await untilSaveEnds(page)).toBe("failed");
    await expect(pdfStatus(page)).toContainText(m.uiCardPdfFailed());
    await expect(pdfStatus(page).getByRole("button")).toHaveCount(0);
    expect(existsSync(join(downloads, PDF_CARD_FILE))).toBe(false);

    chmodSync(downloads, 0o700);
    await pdfButton(page).click();
    expect(await untilSaveEnds(page)).toBe("saved");
    expect(pdfsIn(downloads)).toEqual([PDF_CARD_FILE]);
  } finally {
    if (downloads) chmodSync(downloads, 0o700);
    await close();
  }
});

test("Open hands the saved PDF to the system's viewer", async () => {
  const userDataDir = seedCardPdfCards();
  const { app, page, close } = await launchApp({ userDataDir, withMockProvider: true });
  try {
    await resizeWindow(app, page, { width: 1280, height: 900 });
    // Stand in only for the system's last step; the host still resolves the saved path.
    await app.evaluate(({ shell }) => {
      const paths: string[] = [];
      Reflect.set(globalThis, "cardPdfOpens", paths);
      shell.openPath = async (path) => {
        paths.push(path);
        return "";
      };
    });
    await showCard(page, PDF_CARD_TITLE);
    await stageAtRest(page);
    await pdfButton(page).click();
    expect(await untilSaveEnds(page)).toBe("saved");
    await pdfStatus(page).getByRole("button", { name: m.cardFileOpen() }).click();
    const downloads = await downloadsOf(app);
    await expect
      .poll(() => app.evaluate((): string[] => Reflect.get(globalThis, "cardPdfOpens")))
      .toEqual([join(downloads, PDF_CARD_FILE)]);
  } finally {
    await close();
  }
});

test("prints two saves of one card at once without either losing its page or leaving a listener behind", async () => {
  const userDataDir = seedCardPdfCards();
  const { app, page, close } = await launchApp({ userDataDir, withMockProvider: true });
  try {
    await resizeWindow(app, page, { width: 1280, height: 900 });
    await showCard(page, PDF_CARD_TITLE);
    await stageAtRest(page);
    // The window marks the card for the host while it saves; two saves mark it together.
    const saved = await page.evaluate(async (cardId) => {
      const card = document.querySelector(
        "[data-card-layer] [data-stage-entry=shown] [data-response-card]",
      );
      card?.setAttribute("data-card-pdf-source", cardId);
      try {
        const both = await Promise.all([
          window.infinitary.cards.savePdf({ cardId, name: "First of two" }),
          window.infinitary.cards.savePdf({ cardId, name: "Second of two" }),
        ]);
        return both.map((file) => file.savedAs);
      } finally {
        card?.removeAttribute("data-card-pdf-source");
      }
    }, PDF_CARD_ID);
    expect(saved.sort()).toEqual(["First of two.pdf", "Second of two.pdf"]);
    const downloads = await downloadsOf(app);
    for (const name of saved) {
      const pdf = readPdf(readFileSync(join(downloads, name)));
      expect(squash(pdf.pages.join("\n")), name).toContain(squash(PDF_CARD_FOLDED_WORDS));
    }
    // One download refusal on the print session, however many prints it has served.
    expect(
      await app.evaluate(({ session }) =>
        session.fromPartition("inf-card-pdf", { cache: false }).listenerCount("will-download"),
      ),
    ).toBe(1);
  } finally {
    await close();
  }
});
