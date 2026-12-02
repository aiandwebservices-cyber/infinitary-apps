/**
 * @journey-area src/main/host/cardPdf.ts
 * @journey-area src/main/host/cardPdfDocument.ts
 */
import { CardStore } from "../../../src/core/storage/cardStore";
import { openDatabase } from "../../../src/core/storage/db";
import type { RiskAssessment } from "../../../src/shared/risk";
import { scratchDir } from "../../helpers/scratchDirs";

/**
 * The cards the Download PDF journey saves (docs/card-authoring.md, "The card
 * as a PDF"): a long comparison card whose folded section and wide table
 * hold words only a print that opens and unclips them can carry, a drawing
 * the page script paints on a canvas, a risk chart and a reply thread; a hostile
 * card that tries to load and run things; and a card that is closed so it
 * comes back as a past card.
 */

export const PDF_CARD_ID = "card-pdf-compare";
export const PDF_CARD_TITLE = "AeroCRM compared with the top automotive CRMs";
export const PDF_CARD_FOLDED_WORDS = "Folded sentinel: the appendix names every rival.";
export const PDF_CARD_TABLE_LAST_COLUMN = "Tekion-last-column-sentinel";
export const PDF_CARD_CANVAS_WORDS = "Canvas sentinel: drawn by the page script";
export const PDF_CARD_THREAD_WORDS = "Thread sentinel: which rival is cheapest?";
export const PDF_CARD_SVG_WORDS = "SVG sentinel: seven store loops";
export const PDF_CARD_FACTS_WORDS = "Facts sentinel: 12 moves in 3 waves";

export const HOSTILE_CARD_ID = "card-pdf-hostile";
export const HOSTILE_CARD_TITLE = "A card that reaches for the network";
export const HOSTILE_SENTINEL = "Hostile sentinel: the visible words of a card that misbehaves.";

export const PAST_CARD_ID = "card-pdf-past";
export const PAST_CARD_TITLE = "Closed earlier: the keyboard map";
export const PAST_CARD_WORDS = "Past sentinel: the map has one new row.";

const RISK: RiskAssessment = {
  declared: {
    blast: { level: "low", why: "Only the card corner and one host module change." },
    behavior: { level: "medium", why: "Adds a button people can press." },
    undo: { level: "low", why: "Revert and done." },
    evidence: { level: "low", why: "Saved a real card end to end." },
    sensitivity: { level: "medium", why: "A hidden window renders untrusted card markup." },
    novelty: { level: "medium", why: "New host module beside existing capture code." },
    deps: { level: "low", why: "No new package." },
  },
} as RiskAssessment;

const ROWS = Array.from(
  { length: 40 },
  (_, i) =>
    `<tr><td>Row ${i + 1}</td><td>Pipeline and ADF intake for store ${i + 1}</td><td>Speed to lead under sixty seconds</td><td>${i === 39 ? PDF_CARD_TABLE_LAST_COLUMN : `Column ${i + 1}`}</td></tr>`,
).join("");

const COMPARE_BODY =
  `<p>AeroCRM keeps inventory, recon, floor plan, credit and accounting in one database.</p>` +
  Array.from(
    { length: 10 },
    (_, i) =>
      `<p>Paragraph ${i + 1}: standalone CRMs stop at the pipeline and bill a monthly bridge fee for delayed syncs, while one shared database triggers revenue workflows no standalone tool can see.</p>`,
  ).join("") +
  `<figure><svg viewBox="0 0 400 80" width="100%" role="img" aria-label="loops"><rect x="2" y="2" width="396" height="76" rx="8" fill="none" stroke="currentColor"/><text x="20" y="46">${PDF_CARD_SVG_WORDS}</text></svg><figcaption>One database, seven loops.</figcaption></figure>` +
  `<canvas id="drawn" width="360" height="60" style="display:block;border:1px solid currentColor"></canvas>` +
  `<script>const c=document.getElementById("drawn").getContext("2d");c.fillStyle="#2a8";c.fillRect(0,0,360,60);c.fillStyle="#fff";c.font="18px sans-serif";c.fillText(${JSON.stringify(PDF_CARD_CANVAS_WORDS)},12,36);</script>` +
  `<table><thead><tr><th>Row</th><th>Capability</th><th>Service level</th><th>Rival</th></tr></thead><tbody>${ROWS}</tbody></table>` +
  `<details><summary>Appendix</summary><p>${PDF_CARD_FOLDED_WORDS}</p></details>` +
  `<div class="inf-facts" data-facts><span>${PDF_CARD_FACTS_WORDS}</span></div>`;

/** The hostile card's body: every way a card can ask for something from `origin`, which the print must refuse. */
const hostileBody = (origin: string) =>
  `<p>${HOSTILE_SENTINEL}</p>` +
  `<img src="${origin}/pixel.png" alt="" width="1" height="1">` +
  `<link rel="stylesheet" href="${origin}/sheet.css">` +
  `<div style="background:url(${origin}/bg.png)">styled</div>` +
  `<iframe src="${origin}/frame.html"></iframe>` +
  `<object data="${origin}/o.swf"></object>` +
  `<form action="${origin}/post"><input name="q" value="typed"></form>` +
  `<svg width="40" height="40"><script>window.__ran = true</script><a href="javascript:alert(1)"><circle cx="20" cy="20" r="10"/></a></svg>` +
  `<script>fetch(${JSON.stringify(`${origin}/ping`)});document.title="ran";</script>`;

const ACTIONS = [
  { id: "later", label: "Save for later", variant: "secondary" as const },
  { id: "go", label: "Approve", variant: "primary" as const, default: true },
];

/** Seeds the journey's cards into a scratch home and returns where it is; the hostile card asks `beaconOrigin` for things. */
export function seedCardPdfCards(beaconOrigin = "https://beacon.invalid"): string {
  const userDataDir = scratchDir("infinitary-card-pdf-");
  const db = openDatabase(userDataDir);
  try {
    const store = new CardStore(db);
    store.upsert({
      id: PDF_CARD_ID,
      author: "firstmate",
      meta: "first mate",
      priority: 40,
      title: PDF_CARD_TITLE,
      body: COMPARE_BODY,
      status: "ready",
      createdAt: Date.now(),
      actions: ACTIONS,
      risk: RISK,
    });
    store.appendMessage({ cardId: PDF_CARD_ID, who: "captain", text: PDF_CARD_THREAD_WORDS });
    store.appendMessage({
      cardId: PDF_CARD_ID,
      who: "firstmate",
      text: "Tekion, at the list price.",
    });
    store.upsert({
      id: HOSTILE_CARD_ID,
      author: "crewmate",
      meta: "crewmate",
      priority: 30,
      title: HOSTILE_CARD_TITLE,
      body: hostileBody(beaconOrigin),
      status: "ready",
      createdAt: Date.now() - 1_000,
      actions: ACTIONS,
    });
    store.upsert({
      id: PAST_CARD_ID,
      author: "firstmate",
      priority: 20,
      meta: "first mate",
      title: PAST_CARD_TITLE,
      body: `<p>${PAST_CARD_WORDS}</p><details><summary>Notes</summary><p>Past folded sentinel.</p></details>`,
      status: "ready",
      createdAt: Date.now() - 86_400_000,
      actions: ACTIONS,
    });
    store.resolve(PAST_CARD_ID, "go");
  } finally {
    db.close();
  }
  return userDataDir;
}
