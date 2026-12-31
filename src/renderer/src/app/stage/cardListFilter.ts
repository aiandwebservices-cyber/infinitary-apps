import { COLUMN_ATTRIBUTE, focusedColumn } from "./columnFocus";

/**
 * The entry to light while words are typed over the card list
 * (docs/renderer.md, "The list view"): `lit` where the filter shows it, else
 * the nearest shown one the way the light came `from`, round past either end;
 * null when it shows none. `shown` is in the list's order.
 */
export function litAmong(
  shown: readonly number[],
  lit: number,
  from: number,
  count: number,
): number | null {
  if (shown.includes(lit)) return lit;
  // A step across the whole list is the pager going round its end, so it went the other way.
  const round = Math.abs(lit - from) === count - 1;
  const back = lit < from !== round;
  return (
    (back
      ? (shown.findLast((index) => index < lit) ?? shown.at(-1))
      : (shown.find((index) => index > lit) ?? shown[0])) ?? null
  );
}

/**
 * The filter field Find goes to in place of the card's own find: the resting
 * list's, or the list column's while the keyboard is in that column.
 */
export function listFilterField(): HTMLInputElement | null {
  const list =
    focusedColumn() === "list" ? `[${COLUMN_ATTRIBUTE}="list"]` : "[data-card-list-resting]";
  return document.querySelector<HTMLInputElement>(`${list} [data-card-list-filter]`);
}

/** Whether words narrow the card list, resting or in its column: the words go once it is behind a card. */
export const listNarrowed = (): boolean =>
  document.querySelector("[data-card-list-filtering]") !== null;
