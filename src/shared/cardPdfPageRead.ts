import { COLOR_THEME_ATTRIBUTE, COLOR_THEME_SHEET } from "@shared/colorThemes";

/**
 * The card on the page the button marked, read as text: head, title, the
 * asked line, the files and the frames it holds, in order. Text only: a
 * card's own words are read with `innerText`, never copied as markup.
 */
export function cardPageScript(cardId: string): string {
  return `(() => {
    const root = document.querySelector('[data-response-card][data-card-pdf-source="' + CSS.escape(${JSON.stringify(cardId)}) + '"]');
    if (!root) return null;
    const text = (selector) => {
      const el = root.querySelector(selector);
      return el ? (el.innerText || "").trim() : "";
    };
    const files = [...root.querySelectorAll("[data-card-file]")].map((row) => {
      const line = row.querySelector("[data-card-file-line]");
      return line ? (line.textContent || "").split(" · ").slice(0, 2).join(" · ").trim() : "";
    }).filter(Boolean);
    const frames = [...root.querySelectorAll("iframe")].map((frame) => ({
      name: frame.getAttribute("name") || "",
      facts: frame.closest("[data-card-facts]") !== null,
      body: frame.closest("[data-card-body]") !== null,
    }));
    const body = root.querySelector("[data-card-body]");
    const askedLabel = text("[data-card-asked-label]");
    const askedWords = text("[data-question-bubble-words], [data-card-asked-name]");

    const titleEl = root.querySelector("[data-card-title], [data-past-title]");
    let title = "";
    if (titleEl) {
      const copy = titleEl.cloneNode(true);
      copy.querySelectorAll("[data-card-aside]").forEach((node) => node.remove());
      title = (copy.textContent || "").trim();
    }
    const sheet = document.getElementById(${JSON.stringify(COLOR_THEME_SHEET.id)});
    return {
      chrome: {
        // A live card's chip names its kind; a past card's strip names that it is past and, with no meta line, how it ended.
        // Only those two parts are read: the strip also holds the Find field when Find is open.
        kind: text("[data-card-kind]") || text("[data-past-mark]"),
        key: text("[data-card-key]"),
        meta: text("[data-card-meta]") || text("[data-past-ending]"),
        place: text("[data-card-place]").replace(/^·\\s*/, ""),
        model: text("[data-model-chip]"),
        title,
        revised: text("[data-card-revised]"),
        // The row's own heading (You asked, Run by an automation, From a task) and its words, kept apart.
        askedLabel,
        asked: askedWords || (askedLabel ? "" : text("[data-card-asked-row]")),
        files,
        bodyText: body && !body.querySelector("iframe") ? (body.innerText || "").trim() : "",
      },
      frames,
      theme: document.body.dataset.theme === "light" ? "light" : "dark",
      backdrop: getComputedStyle(document.body).getPropertyValue("--bg-0").trim(),
      colorTheme: document.body.getAttribute(${JSON.stringify(COLOR_THEME_ATTRIBUTE)}),
      colorSheet: sheet ? { rule: sheet.textContent || "", base: sheet.getAttribute(${JSON.stringify(COLOR_THEME_SHEET.base)}) } : null,
    };
  })()`;
}
