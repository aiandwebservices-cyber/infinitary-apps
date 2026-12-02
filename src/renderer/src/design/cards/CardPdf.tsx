import * as m from "@shared/i18n/messages.generated";
import type { AnyCommandId } from "@shared/keyboard";
import { createContext, useContext } from "react";
import { Button } from "../core/Button";
import { IconButton } from "../core/IconButton";

/**
 * The shown card's PDF, lent by the stage to the card it shows (design skill
 * `components/cards/ResponseCard.prompt.md`, "Download as PDF"): where the
 * last save stands and the one press that saves it. A card the stage
 * prepares or keeps drawn while it leaves, a card drawn off the stage, a
 * panel's card and a task's record or browser get none, so they draw no PDF
 * button.
 */
export type CardPdfStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; savedAs: string; notice?: string }
  | { kind: "failed"; words: string };

export type CardPdf = {
  status: CardPdfStatus;
  /** The button's press: prints the card into this computer's Downloads. */
  save: () => void;
  /** Opens the PDF the last save made. */
  open: () => void;
  /** The key hint of the command that does the same (`cards.save-pdf`). */
  keys?: string | undefined;
  "aria-keyshortcuts"?: string | undefined;
  "data-key-command"?: AnyCommandId | undefined;
};

export const CardPdfContext = createContext<CardPdf | null>(null);

/** Lucide file-down: a page with its corner folded and an arrow leaving it. */
const PDF_ICON = (
  <svg
    width={16}
    height={16}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.5}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    <path d="M12 18v-6" />
    <path d="m9 15 3 3 3-3" />
  </svg>
);

/** The page with the arrow, just before Find; nothing where the stage lends no PDF. */
export function CardPdfButton() {
  const pdf = useContext(CardPdfContext);
  if (!pdf) return null;
  return (
    <IconButton
      data-card-pdf=""
      label={m.uiCardPdf()}
      keys={pdf.keys}
      aria-keyshortcuts={pdf["aria-keyshortcuts"]}
      data-key-command={pdf["data-key-command"]}
      off={pdf.status.kind === "saving"}
      onClick={() => pdf.save()}
    >
      {PDF_ICON}
    </IconButton>
  );
}

/**
 * Where the last save stands, in a row of its own above the card's buttons:
 * the name it took in Downloads and an Open, or why it was not saved. It
 * says nothing before the first press.
 */
export function CardPdfStatusRow() {
  const pdf = useContext(CardPdfContext);
  const status = pdf?.status;
  if (!pdf || !status || status.kind === "idle") return null;
  const words =
    status.kind === "saving"
      ? m.cardFileSaving()
      : status.kind === "failed"
        ? status.words
        : (status.notice ?? m.cardFileSaved({ savedAs: status.savedAs }));
  return (
    <div
      data-card-pdf-status={status.kind}
      role="status"
      style={{
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        gap: "var(--space-3)",
        minWidth: 0,
        borderTop: "1px solid var(--line-1)",
        padding: "var(--space-2) var(--space-4)",
        fontSize: "var(--text-xs)",
        color: "var(--fg-3)",
      }}
    >
      <span
        title={words}
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {words}
      </span>
      {status.kind === "saved" && (
        <Button variant="secondary" size="sm" style={{ flexShrink: 0 }} onClick={() => pdf.open()}>
          {m.cardFileOpen()}
        </Button>
      )}
    </div>
  );
}
