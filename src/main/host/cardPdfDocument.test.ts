import type { RiskAssessment } from "@shared/risk";
import { describe, expect, it } from "vitest";
import {
  buildCardPdfHtml,
  CARD_PDF_CSP,
  type CardPdfChrome,
  type CardPdfFrameRead,
  type CardPdfInput,
} from "./cardPdfDocument";

const CHROME: CardPdfChrome = {
  kind: "Decision",
  key: "TASK-7",
  meta: "first mate",
  place: "",
  model: "claude",
  title: "Which editor library should the notes app use?",
  revised: "",
  askedLabel: "You asked · 9:10 AM",
  asked: "Compare the editor libraries for the notes app.",
  files: ["letter.txt · 2 KB"],
  bodyText: "",
};

const FRAME: CardPdfFrameRead = {
  css: "p { color: red } /* </style><script>alert(1)</script> */",
  bodyHtml:
    "<p>The first option keeps edits offline.</p><details open><summary>More</summary>Folded</details>",
  htmlClass: "root-class",
  htmlStyle: "--bg-0: #101010",
  bodyClass: "body-class",
  bodyStyle: "",
};

const RISK = {
  declared: {
    blast: { level: "low", why: "One area." },
    behavior: { level: "high", why: "Changes the default." },
    undo: { level: "low", why: "Revert." },
    evidence: { level: "low", why: "Shown." },
    sensitivity: { level: "low", why: "None." },
    novelty: { level: "low", why: "Old code." },
    deps: { level: "low", why: "None." },
  },
} as RiskAssessment;

const FACTS: CardPdfFrameRead = {
  css: ".inf-facts { color: teal }",
  bodyHtml: "<span>4 libraries weighed over 2 weeks</span>",
  htmlClass: "",
  htmlStyle: "",
  bodyClass: "facts-class",
  bodyStyle: "",
};

const WORDS = { asked: "You asked", thread: "Thread", files: "Files (1)" };

const build = (over: Partial<CardPdfInput> = {}) =>
  buildCardPdfHtml({
    theme: "dark",
    chrome: CHROME,
    body: FRAME,
    facts: null,
    words: WORDS,
    ...over,
  });

describe("buildCardPdfHtml", () => {
  it("lays out the head, the asked line, the body and the file list in reading order", () => {
    const html = build();
    const order = [
      "Decision",
      "TASK-7",
      "Which editor library should the notes app use?</h1>",
      "You asked · 9:10 AM",
      "Compare the editor libraries for the notes app.",
      "The first option keeps edits offline.",
      "Files (1)",
      "letter.txt",
    ].map((words) => html.indexOf(words));
    expect(
      order.every((at) => at >= 0),
      String(order),
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("allows nothing but its own data and carries no script", () => {
    const html = build({ thread: [{ who: "you", time: "1:36 PM", text: "<script>x()</script>" }] });
    expect(html).toContain(`content="${CARD_PDF_CSP}"`);
    expect(CARD_PDF_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:;",
    );
    // Words in a thread are text; the copied CSS above carries `<script` only as inert style text.
    expect(html).toContain("&lt;script&gt;x()&lt;/script&gt;");
    expect(html.replace(/<style>[\s\S]*?<\/style>/, "")).not.toMatch(/<script/i);
  });

  it("cannot be closed early by copied CSS or by words that look like markup", () => {
    const html = build({
      chrome: { ...CHROME, title: '"><img src=x onerror=1>', asked: "<b>bold</b>" },
    });
    expect(html).not.toContain("</style><script>");
    // The browser closes a style element at any casing of its end tag.
    const loud = build({ body: { ...FRAME, css: "a{} </STYLE ><script>x()</script>" } });
    expect(loud).not.toMatch(/<\/style\s*><script>/i);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });

  it("prints the risk legend with each rating's label, level and reason", () => {
    const html = build({ risk: RISK });
    expect(html).toContain('data-risk="behavior"');
    expect(html).toContain("Changes the default.");
    expect(html.match(/data-risk="/g)).toHaveLength(7);
  });

  it("draws the risk radar beside the legend, one dot per rating in its level's color", () => {
    const html = build({ risk: RISK });
    const radar = html.match(/<svg class="cpdf-radar"[\s\S]*?<\/svg>/)?.[0] ?? "";
    expect(radar.match(/<circle /g)).toHaveLength(7);
    expect(radar.match(/fill:var\(--(ok|warn|danger|accent)\)/g)).toHaveLength(7);
    expect(html.indexOf('class="cpdf-risk"')).toBeLessThan(html.indexOf('class="cpdf-radar"'));
    expect(build()).not.toContain('<svg class="cpdf-radar"');
  });

  it("heads the asked row with the page's own label, never a second fixed one", () => {
    const automation = build({
      chrome: { ...CHROME, askedLabel: "Run by an automation · 3:00 AM", asked: "Nightly check" },
    });
    expect(automation).toContain("Run by an automation · 3:00 AM");
    expect(automation).not.toContain("You asked");
    // A row the page gave no label for keeps the fixed heading.
    expect(build({ chrome: { ...CHROME, askedLabel: "" } })).toContain(">You asked<");
    // A label alone, such as a task's key, still prints.
    const from = build({ chrome: { ...CHROME, askedLabel: "From TASK-3", asked: "" } });
    expect(from).toContain("From TASK-3");
  });

  it("prints the facts strip from its own frame after the body", () => {
    const html = build({ facts: FACTS });
    expect(html).toContain('<section class="cpdf-block cpdf-frame facts-class" data-pdf-facts>');
    expect(html).toContain("4 libraries weighed over 2 weeks");
    expect(html).toContain(".inf-facts { color: teal }");
    expect(html.indexOf("data-pdf-body")).toBeLessThan(html.indexOf("data-pdf-facts"));
    expect(build()).not.toContain("data-pdf-facts");
  });

  it("appends the reply thread under its own heading, and omits what is empty", () => {
    const withThread = build({
      thread: [{ who: "you", time: "1:36 PM", text: "Which is cheapest?" }],
    });
    expect(withThread).toContain("data-pdf-thread");
    expect(withThread).toContain("you · 1:36 PM");
    const bare = build({ chrome: { ...CHROME, asked: "", askedLabel: "", files: [] }, thread: [] });
    for (const part of ["data-pdf-thread", "data-pdf-asked", "data-pdf-files", "data-pdf-risk"])
      expect(bare, part).not.toContain(part);
  });

  it("keeps a frame's own root classes and styles, and prints plain words when there is no frame", () => {
    const framed = build();
    expect(framed).toContain('<html data-theme="dark" class="root-class" style="--bg-0: #101010">');
    expect(framed).toContain('<section class="cpdf-block cpdf-frame body-class" data-pdf-body>');
    const plain = build({ body: null, chrome: { ...CHROME, bodyText: "Plain body words" } });
    expect(plain).toContain("Plain body words");
    expect(plain).not.toContain("Body sentinel");
  });

  it("paints the margins with the window's color, and only a color", () => {
    expect(build({ backdrop: "#05070d" })).toContain("@page { background: #05070d; }");
    expect(build({ backdrop: "rgb(5, 7, 13)" })).toContain("@page { background: rgb(5, 7, 13); }");
    const hostile = build({ backdrop: "red; } body { background: url(https://x.invalid/a)" });
    expect(hostile).not.toContain("x.invalid");
    expect(hostile).not.toContain("@page { background:");
  });
});
