import { z } from "zod";
import { riskAssessmentSchema } from "./cards";

/**
 * The Download PDF button on a desktop card (docs/card-authoring.md, "The
 * card as a PDF"). The window's host prints the card's own page; the window
 * adds only what its page keeps as drawings or as store state: the risk
 * assessment the chart plots and the reply thread.
 */

/** The id the saved PDF takes in the window's record of a card's saved files, so Open finds it. */
export const CARD_PDF_FILE_ID = "card-pdf";

/** The most reply lines a PDF carries, and the most characters of one. */
export const CARD_PDF_THREAD_LINES = 200;
export const CARD_PDF_LINE_CHARS = 20_000;

export const cardPdfThreadLineSchema = z.strictObject({
  /** Who spoke, as the thread names them: `You` or the crewmate's name. */
  who: z.string().max(200),
  /** When, as the thread shows it. */
  time: z.string().max(100),
  text: z.string().max(CARD_PDF_LINE_CHARS),
});
export type CardPdfThreadLine = z.infer<typeof cardPdfThreadLineSchema>;

export const cardPdfRequestSchema = z.strictObject({
  cardId: z.string().min(1).max(256),
  /** The PDF's file name without its extension: the card's title. */
  name: z.string().min(1).max(1024),
  risk: riskAssessmentSchema.optional(),
  thread: z.array(cardPdfThreadLineSchema).max(CARD_PDF_THREAD_LINES).optional(),
});
export type CardPdfRequest = z.infer<typeof cardPdfRequestSchema>;
