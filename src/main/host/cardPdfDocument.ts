import type { CardPdfThreadLine } from "@shared/cardPdf";
import type { RiskAssessment } from "@shared/cards";
import { RISK_DIMENSIONS, RISK_LABELS, riskStep, riskTone } from "@shared/risk";
import { radarPoint, riskRadarGeometry } from "@shared/riskRadar";
import { type CaptureColorSheet, captureColorRule } from "./panelCaptureDocument";

/**
 * The HTML document the card's PDF is printed from (docs/card-authoring.md,
 * "The card as a PDF"). The window's page and the card's frames draw in other
 * processes and clip, scroll and animate; this document is a flat copy of
 * what they read out of them, laid out for paper: the frames' own CSS and
 * tokens, the card's chrome as plain blocks, every folded part open and no
 * script of any kind. It loads nothing: every picture and font is inside it.
 */

/** The CSP the print window enforces: only what the document carries itself. */
export const CARD_PDF_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:;";

/** One frame of the card as read inside it: its CSS and its script-free body markup. */
export type CardPdfFrameRead = {
  css: string;
  bodyHtml: string;
  htmlClass: string;
  htmlStyle: string;
  bodyClass: string;
  bodyStyle: string;
};

/** What the page's own markup says of the card's head and rows, as text. */
export type CardPdfChrome = {
  /** The kind chip's word (Decision, Note) or, on a past card, its Past mark. */
  kind: string;
  key: string;
  meta: string;
  place: string;
  model: string;
  title: string;
  revised: string;
  /** The asked row's own heading, such as "You asked · 9:10 AM" or "Run by an automation · 3:00 AM". */
  askedLabel: string;
  asked: string;
  files: string[];
  /** The body when it is not a frame: the words it shows. */
  bodyText: string;
};

export type CardPdfWords = {
  /** The heading over the asked row when the page gave none. */
  asked: string;
  thread: string;
  /** The heading over the card's file list, with its count. */
  files: string;
};

export type CardPdfInput = {
  theme: "dark" | "light";
  /** The window's own `--bg-0`, which the page's margins take so the paper is one color. */
  backdrop?: string;
  colorTheme?: string | null;
  colorSheet?: CaptureColorSheet | null;
  chrome: CardPdfChrome;
  /** The card's body frame, or null when its body is plain words. */
  body: CardPdfFrameRead | null;
  /** The frame drawn in the fact strip over the card's buttons, if any. */
  facts: CardPdfFrameRead | null;
  risk?: RiskAssessment | undefined;
  thread?: readonly CardPdfThreadLine[] | undefined;
  words: CardPdfWords;
};

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Copied CSS is data: a `</style` inside it must not close the element. */
function styleText(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

/** A frame's own root attributes, which its scripts may have set after the page loaded. */
function attrs(className: string, style: string): string {
  return `${className ? ` class="${escapeHtml(className)}"` : ""}${style ? ` style="${escapeHtml(style)}"` : ""}`;
}

/** A frame's body as a section: its own classes join ours, since an element's second `class` attribute is dropped. */
function frameSection(name: string, frame: CardPdfFrameRead): string {
  const own = attrs("", frame.bodyStyle);
  const classes = escapeHtml(`cpdf-block cpdf-frame ${frame.bodyClass}`.trim());
  return `<section class="${classes}" data-pdf-${name}${own}>${frame.bodyHtml}</section>`;
}

const PRINT_CSS = `
@page { size: A4; margin: 16mm 14mm 18mm; }
html, body { margin: 0; height: auto !important; overflow: visible !important; background: var(--bg-0); color: var(--fg-2); }
body { font-family: var(--font-sans, system-ui, sans-serif); font-size: 13px; line-height: 1.5; padding: 0; }
*, *::before, *::after { animation: none !important; transition: none !important; }
.cpdf-page { max-width: none; }
.cpdf-head { font-family: var(--font-mono, monospace); font-size: 11px; color: var(--fg-3); display: flex; flex-wrap: wrap; gap: 4px 10px; }
.cpdf-title { margin: 6px 0 0; font-size: 22px; font-weight: 500; line-height: 1.25; color: var(--fg-1); break-after: avoid; }
.cpdf-revised { margin-top: 2px; font-family: var(--font-mono, monospace); font-size: 11px; color: var(--fg-3); }
.cpdf-block { margin-top: 14px; }
.cpdf-label { font-family: var(--font-mono, monospace); font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--fg-3); margin: 0 0 4px; break-after: avoid; }
.cpdf-asked { white-space: pre-wrap; color: var(--fg-1); overflow-wrap: anywhere; }
.cpdf-riskbox { display: flex; gap: 16px; align-items: flex-start; break-inside: avoid; }
.cpdf-riskbox .cpdf-risk { flex: 1; min-width: 0; }
.cpdf-radar { flex: none; }
.cpdf-risk { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.cpdf-risk li { display: grid; grid-template-columns: 10px 1fr; gap: 8px; align-items: baseline; break-inside: avoid; }
.cpdf-risk i { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.cpdf-risk b { font-weight: 500; color: var(--fg-1); }
.cpdf-risk small { display: block; font-size: 12px; color: var(--fg-3); }
.cpdf-files { margin: 0; padding-left: 18px; font-family: var(--font-mono, monospace); font-size: 12px; overflow-wrap: anywhere; }
.cpdf-thread { display: grid; gap: 8px; }
.cpdf-line { break-inside: avoid; }
.cpdf-line span { font-family: var(--font-mono, monospace); font-size: 11px; color: var(--fg-3); }
.cpdf-line p { margin: 2px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--fg-1); }
.cpdf-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.cpdf-frame, .cpdf-frame * { overflow: visible !important; max-height: none !important; text-overflow: clip !important; }
.cpdf-frame img, .cpdf-frame svg, .cpdf-frame video { max-width: 100%; height: auto; }
.cpdf-frame table { max-width: 100%; }
.cpdf-frame td, .cpdf-frame th, .cpdf-frame p, .cpdf-frame li, .cpdf-frame pre, .cpdf-frame code { overflow-wrap: anywhere; }
.cpdf-frame pre { white-space: pre-wrap; }
.cpdf-frame tr, .cpdf-frame img, .cpdf-frame svg, .cpdf-frame figure { break-inside: avoid; }
.cpdf-frame h1, .cpdf-frame h2, .cpdf-frame h3 { break-after: avoid; }
`;

/** A color the window's own tokens hold, and nothing else, so a copied value cannot carry CSS. */
const COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([0-9a-z%.,\s/-]+\))$/i;

function pageBackground(backdrop: string | undefined): string {
  return backdrop && COLOR.test(backdrop) ? `@page { background: ${backdrop}; }` : "";
}

function head(chrome: CardPdfChrome): string {
  const parts = [chrome.kind, chrome.key, chrome.meta, chrome.place, chrome.model].filter(
    (part) => part !== "",
  );
  return parts.length
    ? `<div class="cpdf-head">${parts.map((part) => `<span>${escapeHtml(part)}</span>`).join("")}</div>`
    : "";
}

function riskList(risk: RiskAssessment): string {
  const rows = RISK_DIMENSIONS.map((dimension) => {
    const rating = risk.declared[dimension];
    const words = RISK_LABELS[dimension];
    return `<li data-risk="${dimension}"><i style="background:var(--${riskTone(rating.level)})"></i><span><b>${escapeHtml(words.label)}</b> · ${escapeHtml(words.levels[rating.level])}<small>${escapeHtml(rating.why)}</small></span></li>`;
  });
  return `<ul class="cpdf-risk">${rows.join("")}</ul>`;
}

/** The card's risk radar as the window draws it (`RiskChart`), without the labels the legend beside it carries. */
function riskRadar(risk: RiskAssessment): string {
  const { cx, cy, radius, axes, width, height } = riskRadarGeometry();
  const ring = (step: number) =>
    axes.map((axis) => radarPoint({ cx, cy }, (radius * step) / 3, axis.angle).join(",")).join(" ");
  const points = axes.map((axis) => ({
    dimension: axis.dimension,
    at: radarPoint(
      { cx, cy },
      (radius * riskStep(risk.declared[axis.dimension].level)) / 3,
      axis.angle,
    ),
  }));
  const rings = [1, 2, 3]
    .map((step) => `<polygon points="${ring(step)}" fill="none" style="stroke:var(--line-1)"/>`)
    .join("");
  const spokes = axes
    .map((axis) => {
      const [x, y] = radarPoint({ cx, cy }, radius, axis.angle);
      return `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" style="stroke:var(--line-1)"/>`;
    })
    .join("");
  const shape = `<polygon points="${points.map((point) => point.at.join(",")).join(" ")}" stroke-width="1.25" stroke-linejoin="round" style="fill:var(--accent-dim);stroke:var(--accent)"/>`;
  const dots = points
    .map(
      (point) =>
        `<circle cx="${point.at[0]}" cy="${point.at[1]}" r="4" stroke-width="1.5" style="fill:var(--${riskTone(risk.declared[point.dimension].level)});stroke:var(--bg-2)"/>`,
    )
    .join("");
  return `<svg class="cpdf-radar" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">${rings}${spokes}${shape}${dots}</svg>`;
}

export function buildCardPdfHtml(input: CardPdfInput): string {
  const { chrome, body, facts, words } = input;
  const theme = input.theme === "light" ? "light" : "dark";
  const root = body ?? facts;
  const css = [body?.css, facts?.css].filter((text): text is string => !!text).join("\n");
  const section = (label: string, inner: string, name: string) =>
    `<section class="cpdf-block" data-pdf-${name}><h2 class="cpdf-label">${escapeHtml(label)}</h2>${inner}</section>`;
  const parts: string[] = [head(chrome)];
  if (chrome.title) parts.push(`<h1 class="cpdf-title">${escapeHtml(chrome.title)}</h1>`);
  if (chrome.revised) parts.push(`<div class="cpdf-revised">${escapeHtml(chrome.revised)}</div>`);
  if (chrome.asked || chrome.askedLabel)
    parts.push(
      section(
        chrome.askedLabel || words.asked,
        chrome.asked ? `<div class="cpdf-asked">${escapeHtml(chrome.asked)}</div>` : "",
        "asked",
      ),
    );
  if (input.risk)
    parts.push(
      `<section class="cpdf-block cpdf-riskbox" data-pdf-risk>${riskList(input.risk)}${riskRadar(input.risk)}</section>`,
    );
  if (body) {
    parts.push(frameSection("body", body));
  } else if (chrome.bodyText) {
    parts.push(
      `<section class="cpdf-block cpdf-text" data-pdf-body>${escapeHtml(chrome.bodyText)}</section>`,
    );
  }
  if (facts) {
    parts.push(frameSection("facts", facts));
  }
  if (chrome.files.length) {
    const items = chrome.files.map((file) => `<li>${escapeHtml(file)}</li>`).join("");
    parts.push(section(words.files, `<ul class="cpdf-files">${items}</ul>`, "files"));
  }
  if (input.thread?.length) {
    const lines = input.thread
      .map(
        (line) =>
          `<div class="cpdf-line"><span>${escapeHtml(line.who)} · ${escapeHtml(line.time)}</span><p>${escapeHtml(line.text)}</p></div>`,
      )
      .join("");
    parts.push(section(words.thread, `<div class="cpdf-thread">${lines}</div>`, "thread"));
  }
  return `<!doctype html>
<html data-theme="${theme}"${attrs(root?.htmlClass ?? "", root?.htmlStyle ?? "")}>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CARD_PDF_CSP}">
<title>${escapeHtml(chrome.title)}</title>
<style>
${styleText(css)}
${styleText(captureColorRule(theme, input.colorTheme, input.colorSheet))}
${PRINT_CSS}
${pageBackground(input.backdrop)}
</style>
</head>
<body data-theme="${theme}">
<main class="cpdf-page">
${parts.join("\n")}
${CLOSING_TAGS}
`;
}

/** The document's last lines, kept apart so a test fixture that closes its own HTML does not read as copying them. */
const CLOSING_TAGS = ["</main>", "</body>", "</html>"].join("\n");
