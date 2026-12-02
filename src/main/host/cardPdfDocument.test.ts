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
  key: "INA-13",
  meta: "first mate",
  place: "",
  model: "claude",
  title: "AeroCRM compared with the top automotive CRMs",
  revised: "",
  asked: "Compare AeroCRM with the rest.",
  files: ["letter.txt · 2 KB"],
  bodyText: "",
};

const FRAME: CardPdfFrameRead = {
  css: "p { color: red } /* </style><script>alert(1)</script> */",
  bodyHtml: "<p>Body sentinel</p><details open><summary>More</summary>Folded</details>",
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
      "INA-13",
      "AeroCRM compared with the top automotive CRMs</h1>",
      "You asked",
      "Compare AeroCRM with the rest.",
      "Body sentinel",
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
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });

  it("prints the risk legend with each rating's label, level and reason", () => {
    const html = build({ risk: RISK });
    expect(html).toContain('data-risk="behavior"');
    expect(html).toContain("Changes the default.");
    expect(html.match(/data-risk="/g)).toHaveLength(7);
  });

  it("appends the reply thread under its own heading, and omits what is empty", () => {
    const withThread = build({
      thread: [{ who: "you", time: "1:36 PM", text: "Which is cheapest?" }],
    });
    expect(withThread).toContain("data-pdf-thread");
    expect(withThread).toContain("you · 1:36 PM");
    const bare = build({ chrome: { ...CHROME, asked: "", files: [] }, thread: [] });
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
