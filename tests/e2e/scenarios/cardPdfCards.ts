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
export const PDF_CARD_TITLE = "Pick an editor library for the notes app";
export const PDF_CARD_FILE = `${PDF_CARD_TITLE}.pdf`;
export const PDF_CARD_FOLDED_WORDS = "The appendix lists every library the team weighed.";
export const PDF_CARD_TABLE_LAST_COLUMN = "Offline plugin, community-maintained";
export const PDF_CARD_CANVAS_WORDS = "Weekly releases, drawn by the page script";
export const PDF_CARD_THREAD_WORDS = "Which option keeps comments working offline?";
export const PDF_CARD_REPLY_WORDS = "The third option, through its offline plugin.";
export const PDF_CARD_SVG_WORDS = "Seven editing loops";
export const PDF_CARD_FACTS_WORDS = "4 libraries weighed over 2 weeks";

export const HOSTILE_CARD_ID = "card-pdf-hostile";
export const HOSTILE_CARD_TITLE = "Does a card that reaches for the network still print?";
/** The saved file's name: the title's "?" is one Windows refuses in a name, so Downloads writes "-" there. */
export const HOSTILE_CARD_FILE = "Does a card that reaches for the network still print-.pdf";
export const HOSTILE_SENTINEL = "The visible words of a card that misbehaves.";

export const PAST_CARD_ID = "card-pdf-past";
export const PAST_CARD_TITLE = "Closed earlier: the keyboard map";
export const PAST_CARD_WORDS = "The map has one new row for saving a card.";
export const PAST_CARD_FOLDED_WORDS = "The notes explain where the new row sits.";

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

const CAPABILITIES = [
  "Rich text with headings and lists",
  "Inline comments and mentions",
  "Offline edits that merge on reconnect",
  "Tables with merged cells",
  "Markdown shortcuts",
  "Drag to reorder blocks",
  "Version history",
  "Export to Markdown",
];
const LEVELS = ["Built in", "Official plugin", "Community plugin", "Not supported"];

const ROWS = Array.from(
  { length: 40 },
  (_, i) =>
    `<tr><td>${i + 1}</td><td>${CAPABILITIES[i % CAPABILITIES.length]}</td><td>${LEVELS[i % LEVELS.length]}</td><td>${i === 39 ? PDF_CARD_TABLE_LAST_COLUMN : `Library ${(i % 4) + 1}`}</td></tr>`,
).join("");

const OPTION_NOTES = [
  "Ships weekly releases and keeps its changelog short.",
  "Needs a paid license for comments, which the budget does not cover.",
  "Stores edits as operations, so offline changes merge without a server.",
  "Has the largest plugin list, though most plugins lack tests.",
  "Loads in under 80 ms on the oldest laptop we test on.",
  "Pastes from other editors without losing lists or links.",
  "Keeps its schema in one file, which makes migrations small.",
  "Ships types, but its docs lag two releases behind.",
  "Has one maintainer, which raises the risk of a stalled project.",
  "Passes every screen reader check we ran against it.",
];

const COMPARE_BODY =
  `<p>The notes app needs rich text, comments and offline edits in one library.</p>` +
  OPTION_NOTES.map((note, i) => `<p>Option ${i + 1}: ${note}</p>`).join("") +
  `<figure><svg viewBox="0 0 400 80" width="100%" role="img" aria-label="loops"><rect x="2" y="2" width="396" height="76" rx="8" fill="none" stroke="currentColor"/><text x="20" y="46">${PDF_CARD_SVG_WORDS}</text></svg><figcaption>One schema, seven loops.</figcaption></figure>` +
  `<canvas id="drawn" width="360" height="60" style="display:block;border:1px solid currentColor"></canvas>` +
  `<script>const c=document.getElementById("drawn").getContext("2d");c.fillStyle="#2a8";c.fillRect(0,0,360,60);c.fillStyle="#fff";c.font="18px sans-serif";c.fillText(${JSON.stringify(PDF_CARD_CANVAS_WORDS)},12,36);</script>` +
  `<table><thead><tr><th>Row</th><th>Capability</th><th>Support</th><th>Library</th></tr></thead><tbody>${ROWS}</tbody></table>` +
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
      // A card with a risk chart and no buttons takes the host's fact strip, which the stage draws in a frame of its own above its foot.
      actions: [],
      risk: RISK,
    });
    store.appendMessage({ cardId: PDF_CARD_ID, who: "captain", text: PDF_CARD_THREAD_WORDS });
    store.appendMessage({
      cardId: PDF_CARD_ID,
      who: "firstmate",
      text: PDF_CARD_REPLY_WORDS,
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
      body: `<p>${PAST_CARD_WORDS}</p><details><summary>Notes</summary><p>${PAST_CARD_FOLDED_WORDS}</p></details>`,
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
