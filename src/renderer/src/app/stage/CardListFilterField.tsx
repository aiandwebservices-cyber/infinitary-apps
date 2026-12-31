import { formatNumber } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import { FIND_ICON } from "../../design/cards/CardFind";
import { IconButton } from "../../design/core/IconButton";
import { KeyCap } from "../../design/core/KeyCap";
import type { CommandKeys } from "../keyHints";

const clearIcon = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

/**
 * The filter in the card list's head (design skill CardStack, "The list
 * view"): the key that reaches it while it is empty, and how many cards match
 * with a clear button while it holds words. Its keys are the list's
 * (`CardList`), so ↑, ↓ and Enter work without leaving it.
 */
export function CardListFilterField({
  words,
  shown,
  total,
  keys,
  controls,
  lit,
  onWords,
  onKeyDown,
  ref,
}: {
  words: string;
  shown: number;
  total: number;
  keys?: CommandKeys | undefined;
  /** The ids of the lists it narrows. */
  controls: string;
  /** The id of the row Enter opens. */
  lit: string | undefined;
  onWords: (words: string) => void;
  onKeyDown: React.KeyboardEventHandler<HTMLInputElement>;
  ref: React.RefObject<HTMLInputElement | null>;
}) {
  const filtering = words.trim() !== "";
  return (
    <span
      data-card-list-filter-box=""
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--space-2)",
        flex: "1 1 160px",
        minWidth: 0,
        height: 32,
        boxSizing: "border-box",
        paddingInlineStart: "var(--space-2)",
        paddingInlineEnd: 2,
        background: "var(--surface-input)",
        border: "1px solid var(--field-line, var(--line-1))",
        borderRadius: "var(--radius-m)",
      }}
    >
      <span style={{ display: "flex", flexShrink: 0, color: "var(--fg-1)" }}>{FIND_ICON}</span>
      <input
        ref={ref}
        data-card-list-filter=""
        type="text"
        role="combobox"
        aria-label={m.uiCardListFilter()}
        aria-expanded="true"
        aria-controls={controls}
        aria-autocomplete="list"
        aria-activedescendant={lit}
        aria-keyshortcuts={keys?.["aria-keyshortcuts"]}
        placeholder={m.uiCardListFilter()}
        autoComplete="off"
        spellCheck={false}
        value={words}
        onChange={(event) => onWords(event.currentTarget.value)}
        onKeyDown={onKeyDown}
        style={{
          flex: 1,
          minWidth: 0,
          padding: 0,
          border: "none",
          background: "transparent",
          outline: "none",
          color: "var(--fg-1)",
          fontFamily: "var(--font-ui)",
          fontSize: "var(--text-sm)",
        }}
      />
      {words === "" && keys?.keys && (
        <KeyCap>
          <span style={{ color: "var(--fg-1)" }}>{keys.keys}</span>
        </KeyCap>
      )}
      <span
        data-card-list-filter-count=""
        aria-live="polite"
        style={{
          flexShrink: 0,
          fontSize: "var(--text-xs)",
          color: "var(--fg-1)",
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap",
        }}
      >
        {filtering &&
          m.uiCardListFilterCount({ shown: formatNumber(shown), total: formatNumber(total) })}
      </span>
      {words !== "" && (
        <IconButton
          data-card-list-filter-clear=""
          size={26}
          label={m.uiCardListFilterClear()}
          keys="Esc"
          onClick={() => {
            onWords("");
            ref.current?.focus({ preventScroll: true });
          }}
        >
          {clearIcon}
        </IconButton>
      )}
    </span>
  );
}
