import {
  CARD_PDF_FILE_ID,
  CARD_PDF_LINE_CHARS,
  CARD_PDF_THREAD_LINES,
  type CardPdfThreadLine,
} from "@shared/cardPdf";
import type { CardMessage, RiskAssessment } from "@shared/cards";
import * as m from "@shared/i18n/messages.generated";
import type { AnyCommandId } from "@shared/keyboard";
import { useCallback, useRef, useState } from "react";
import type { CardPdf, CardPdfStatus } from "../design/cards/CardPdf";
import { shownText, timeOf } from "./CardThread";
import { THREAD_WHO_LABELS } from "./threadWords";

/** The attribute that tells the window's host which card on the page to print. */
export const CARD_PDF_SOURCE = "data-card-pdf-source";

/** The thread as the PDF prints it: each line's words as the thread shows them, never more than the request carries. */
export function cardPdfThread(messages: readonly CardMessage[]): CardPdfThreadLine[] {
  return messages
    .map((message) => ({
      who: THREAD_WHO_LABELS[message.who],
      time: timeOf(message.at),
      text: shownText(message).slice(0, CARD_PDF_LINE_CHARS),
    }))
    .filter((line) => line.text.trim() !== "")
    .slice(-CARD_PDF_THREAD_LINES);
}

type Keys = {
  keys?: string | undefined;
  "aria-keyshortcuts"?: string | undefined;
  "data-key-command"?: AnyCommandId | undefined;
};

/**
 * The shown card's PDF button and its status (`CardPdfContext`). The card on
 * the page is marked for the window's host while it prints, so the host reads
 * this card's own drawing and no other; the risk assessment and the thread,
 * which the page keeps as state, ride with the request.
 */
export function useCardPdf(input: {
  /** The stage entry's id, which finds the card on the page. */
  entryId: string;
  /** The card's own id: the key its saved files are kept under. */
  cardId: string;
  title: string;
  risk: RiskAssessment | undefined;
  messages: readonly CardMessage[];
  keys: Keys;
}): CardPdf {
  const { entryId, cardId, title, risk, messages, keys } = input;
  const [held, setHeld] = useState<{ cardId: string; status: CardPdfStatus } | null>(null);
  const saving = useRef(false);
  const status: CardPdfStatus = held?.cardId === cardId ? held.status : { kind: "idle" };
  const say = useCallback((next: CardPdfStatus) => setHeld({ cardId, status: next }), [cardId]);

  const save = useCallback(async () => {
    if (saving.current) return;
    saving.current = true;
    say({ kind: "saving" });
    const card = document.querySelector<HTMLElement>(
      `[data-card-layer] [data-stage-entry="shown"][data-stage-entry-id="${CSS.escape(entryId)}"] [data-response-card]`,
    );
    card?.setAttribute(CARD_PDF_SOURCE, cardId);
    try {
      const saved = await window.infinitary.cards.savePdf({
        cardId,
        name: title.trim() || cardId,
        ...(risk ? { risk } : {}),
        thread: cardPdfThread(messages),
      });
      say({ kind: "saved", savedAs: saved.savedAs });
    } catch {
      say({ kind: "failed", words: m.uiCardPdfFailed() });
    } finally {
      card?.removeAttribute(CARD_PDF_SOURCE);
      saving.current = false;
    }
  }, [entryId, cardId, title, risk, messages, say]);

  const open = useCallback(async () => {
    const was = status.kind === "saved" ? status.savedAs : "";
    try {
      const result = await window.infinitary.cards.openSavedFile(cardId, CARD_PDF_FILE_ID);
      if (result === "missing") say({ kind: "failed", words: m.cardFileMissing({ name: was }) });
      else if (result === "revealed")
        say({ kind: "saved", savedAs: was, notice: m.cardFileRevealed({ name: was }) });
      else if (result === "failed") say({ kind: "failed", words: m.cardFileOpenFailed() });
    } catch {
      say({ kind: "failed", words: m.cardFileOpenFailed() });
    }
  }, [cardId, status, say]);

  return { status, save: () => void save(), open: () => void open(), ...keys };
}
