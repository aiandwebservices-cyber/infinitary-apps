import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CardPdfRequest } from "@shared/cardPdf";
import { cardPageScript } from "@shared/cardPdfPageRead";
import * as m from "@shared/i18n/messages.generated";
import {
  app,
  BrowserWindow,
  type Session,
  session,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { answerFrameRequest, type FrameHosts } from "../frames/frameProtocol";
import { buildCardPdfHtml, type CardPdfChrome, type CardPdfFrameRead } from "./cardPdfDocument";
import { CAPTURE_WINDOW_BACKGROUND } from "./panelCaptureDocument";

/**
 * Prints a card to a PDF (docs/card-authoring.md, "The card as a PDF").
 *
 * The page the captain sees is not what is printed: it clips, scrolls and
 * draws the card's body in a frame of its own. So the card is read twice,
 * once from the window's page for its head, title, asked line and files, and
 * once from inside each of its frames for their CSS and markup, with the
 * scripts removed and every folded part opened. The copy is laid out as a
 * document (`./cardPdfDocument.ts`) and printed by a hidden window that has
 * no script, no network and no way to leave its one file: its own session,
 * kept in memory, answers no request but that file's.
 */

/** The window's own session for printing, never the window's or a card's. */
const PRINT_PARTITION = "inf-card-pdf";

const printWindows = new WeakSet<BrowserWindow>();

/** The print windows, which are never the app's (`appWindows`). */
export function isCardPdfWindow(win: BrowserWindow): boolean {
  return printWindows.has(win);
}

/** The most of one picture or font the printed copy carries, and of all of them. */
const MAX_INLINE_BYTES = 24 * 1024 * 1024;
const MAX_INLINE_TOTAL = 96 * 1024 * 1024;

/** The longest a frame may take to answer a read, and the print to finish. */
const READ_TIMEOUT_MS = 20_000;
const PRINT_TIMEOUT_MS = 60_000;

type PageRead = {
  chrome: CardPdfChrome;
  frames: { name: string; facts: boolean; body: boolean }[];
  theme: "dark" | "light";
  backdrop: string;
  colorTheme: string | null;
  colorSheet: { rule: string; base: string | null } | null;
};

/**
 * A frame's drawing as the frame holds it now. Canvases become pictures,
 * what a person picked in a form stays picked, every `details` is open, and
 * nothing that runs or loads survives: script, frames, objects, links, meta,
 * base, every inline handler and every form's address.
 */
const FRAME_SCRIPT = `(async () => {
  const body = document.body;
  if (!body) return null;
  const clone = body.cloneNode(true);
  const canvases = [...body.querySelectorAll("canvas")];
  clone.querySelectorAll("canvas").forEach((node, i) => {
    const live = canvases[i];
    let url = "";
    try { url = live.toDataURL("image/png"); } catch { url = ""; }
    if (!url || url === "data:,") { node.remove(); return; }
    const img = document.createElement("img");
    img.src = url;
    img.alt = live.getAttribute("aria-label") || "";
    img.setAttribute("style", (node.getAttribute("style") || "") + ";width:" + live.clientWidth + "px;height:" + live.clientHeight + "px");
    node.replaceWith(img);
  });
  const fields = [...body.querySelectorAll("input, textarea, select")];
  clone.querySelectorAll("input, textarea, select").forEach((node, i) => {
    const live = fields[i];
    if (!live) return;
    if (node.tagName === "INPUT") {
      if (live.type === "checkbox" || live.type === "radio") {
        if (live.checked) node.setAttribute("checked", ""); else node.removeAttribute("checked");
      } else node.setAttribute("value", live.value);
    } else if (node.tagName === "TEXTAREA") {
      node.textContent = live.value;
    } else {
      [...node.options].forEach((option, j) => {
        if (live.options[j] && live.options[j].selected) option.setAttribute("selected", ""); else option.removeAttribute("selected");
      });
    }
  });
  clone.querySelectorAll("details").forEach((node) => node.setAttribute("open", ""));
  // The spacer that keeps the first lines clear of the risk chart: the print has no chart over the body.
  clone.querySelectorAll("[data-inf-inset]").forEach((node) => node.remove());
  clone.querySelectorAll("script, iframe, object, embed, link, meta, base, noscript").forEach((node) => node.remove());
  clone.querySelectorAll("*").forEach((node) => {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || name === "action" || name === "formaction") node.removeAttribute(attribute.name);
      else if (["href", "src", "action", "formaction", "xlink:href", "srcset"].includes(name) && /^\\s*(javascript|vbscript):/i.test(attribute.value)) node.removeAttribute(attribute.name);
    }
  });
  const chunks = [];
  for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) {
    try { chunks.push([...sheet.cssRules].map((rule) => rule.cssText).join("\\n")); } catch { /* a sheet it may not read is left out */ }
  }
  const root = document.documentElement;
  return {
    css: chunks.join("\\n"),
    bodyHtml: clone.innerHTML,
    htmlClass: root.getAttribute("class") || "",
    htmlStyle: root.getAttribute("style") || "",
    bodyClass: body.getAttribute("class") || "",
    bodyStyle: body.getAttribute("style") || "",
  };
})()`;

type Step = "card" | "frame" | "page" | "print";

function within<T>(work: Promise<T>, ms: number, step: Step): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`card pdf: ${step} step took too long`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** The frame of the page named `name`: the card's iframes carry a name of their own, and srcdoc frames share one address. Read from the host's own record, so a frame that has stopped answering cannot stall the search. */
function frameNamed(contents: WebContents, name: string): WebFrameMain | undefined {
  if (!name) return undefined;
  return contents.mainFrame.framesInSubtree.find(
    (frame) => frame !== contents.mainFrame && frame.name === name,
  );
}

async function readFrame(contents: WebContents, name: string): Promise<CardPdfFrameRead | null> {
  const frame = frameNamed(contents, name);
  if (!frame) return null;
  const read = (await within(
    frame.executeJavaScript(FRAME_SCRIPT, true),
    READ_TIMEOUT_MS,
    "frame",
  )) as CardPdfFrameRead | null;
  return read;
}

const APP_FRAME_URL = /app-frame:\/\/(?:fonts|images|typefaces)\/[A-Za-z0-9._-]+/g;

/**
 * Replaces each picture and font the card names by address with the bytes
 * themselves, read from the same places the page reads them. The print
 * window loads nothing, so this is how they reach it; an address that is
 * not a picture or a font of the card is left, and is refused there.
 */
export async function inlineFrameAssets(texts: string[], hosts: FrameHosts): Promise<string[]> {
  const urls = new Set<string>();
  for (const text of texts) for (const url of text.match(APP_FRAME_URL) ?? []) urls.add(url);
  const data = new Map<string, string>();
  let total = 0;
  for (const url of urls) {
    const response = await answerFrameRequest(url, hosts);
    if (!response.ok) continue;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (
      bytes.length === 0 ||
      bytes.length > MAX_INLINE_BYTES ||
      total + bytes.length > MAX_INLINE_TOTAL
    )
      continue;
    total += bytes.length;
    const type = response.headers.get("content-type") ?? "application/octet-stream";
    data.set(url, `data:${type};base64,${bytes.toString("base64")}`);
  }
  return texts.map((text) => text.replace(APP_FRAME_URL, (url) => data.get(url) ?? url));
}

let documentDir: Promise<string> | undefined;

/**
 * The print documents live in the app's own userData, never the shared temp
 * directory: each is removed once its PDF is made, and whatever a killed
 * process left there is cleared by the next process's first print.
 */
function printDocumentDir(): Promise<string> {
  documentDir ??= (async () => {
    const dir = join(app.getPath("userData"), "cache", "card-pdf");
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    return dir;
  })().catch((error: unknown) => {
    documentDir = undefined;
    throw error;
  });
  return documentDir;
}

/** The documents the print windows now load: the only files the print session answers. */
const printingFiles = new Set<string>();

let prepared: Session | undefined;

/**
 * The print session: in memory, answering no request but a document being
 * printed. It is set up once, since a listener or request filter added per
 * print would pile up or replace the one a print already running depends on.
 */
function printSession(): Session {
  if (prepared) return prepared;
  const ses = session.fromPartition(PRINT_PARTITION, { cache: false });
  ses.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on("will-download", (event) => event.preventDefault());
  ses.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: !printingFiles.has(details.url) && !details.url.startsWith("data:") });
  });
  prepared = ses;
  return ses;
}

/** What a page's footer says: its number of the whole, in the card's own look. */
function footer(theme: "dark" | "light"): string {
  const color = theme === "light" ? "#5d6677" : "#9aa3b5";
  return `<div style="width:100%;font-size:8px;text-align:center;color:${color};font-family:sans-serif"><span class="pageNumber"></span> / <span class="totalPages"></span></div>`;
}

/**
 * Reads the card the window marked for printing and prints it. The PDF is
 * made here and returned; saving it into Downloads is the caller's.
 */
export async function printCardPdf(
  sender: WebContents,
  request: CardPdfRequest,
  hosts: FrameHosts,
): Promise<Buffer> {
  const page = (await within(
    sender.mainFrame.executeJavaScript(cardPageScript(request.cardId), true),
    READ_TIMEOUT_MS,
    "card",
  )) as PageRead | null;
  if (!page) throw new Error("The card is not on the page.");
  const bodyFrame = page.frames.find((frame) => frame.body && !frame.facts);
  const factsFrame = page.frames.find((frame) => frame.facts);
  const body = bodyFrame ? await readFrame(sender, bodyFrame.name) : null;
  const facts = factsFrame ? await readFrame(sender, factsFrame.name) : null;
  const html = buildCardPdfHtml({
    theme: page.theme,
    backdrop: page.backdrop,
    colorTheme: page.colorTheme,
    colorSheet: page.colorSheet,
    chrome: page.chrome,
    body,
    facts,
    risk: request.risk,
    thread: request.thread,
    words: {
      asked: m.cardAskedYouAsked(),
      thread: m.cardThreadLabel(),
      files: m.cardFilesAll({ count: page.chrome.files.length }),
    },
  });
  const [inlined] = await inlineFrameAssets([html], hosts);
  const file = join(await printDocumentDir(), `${randomUUID()}.html`);
  const allowed = pathToFileURL(file).href;
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    backgroundColor: CAPTURE_WINDOW_BACKGROUND[page.theme],
    webPreferences: {
      session: printSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      javascript: false,
      backgroundThrottling: false,
    },
  });
  printWindows.add(win);
  try {
    printingFiles.add(allowed);
    // The only navigation this window makes is the load below.
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    await writeFile(file, inlined ?? html, "utf8");
    await within(win.loadFile(file), PRINT_TIMEOUT_MS, "page");
    return await within(
      win.webContents.printToPDF({
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter: true,
        headerTemplate: "<span></span>",
        footerTemplate: footer(page.theme),
        generateTaggedPDF: true,
        generateDocumentOutline: true,
      }),
      PRINT_TIMEOUT_MS,
      "print",
    );
  } finally {
    printingFiles.delete(allowed);
    printWindows.delete(win);
    if (!win.isDestroyed()) win.destroy();
    await rm(file, { force: true }).catch(() => undefined);
  }
}
