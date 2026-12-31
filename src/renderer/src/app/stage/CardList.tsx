import { CARD_LEAVE, wordedNoteDone } from "@shared/cardLeave";
import { type Card, cardPresentation, firstmateOwnCard } from "@shared/cards";
import { endedAsideCornerOf } from "@shared/endedCard";
import { FACT_GAP } from "@shared/factGap";
import { formatDate, formatTime } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { cardTaskOf, useCardTask } from "../../cards/cardTask";
import { HEAD_PROJECTS_SHOWN } from "../../cards/TaskKey";
import { taskKeyIndex } from "../../cards/taskLinks";
import { CARD_MAX_HEIGHT, cardKindChip } from "../../design/cards/ResponseCard";
import { Badge, type BadgeTone } from "../../design/core/Badge";
import { ICON_BUTTON_SIZE, IconButton } from "../../design/core/IconButton";
import { useRestLabel } from "../../design/core/restLabel";
import { StatusDot } from "../../design/core/StatusDot";
import { TaskPriorityMark } from "../../design/core/TaskPriorityMark";
import { TaskKeyText } from "../../design/panel/TaskKey";
import { endedUnsent } from "../cardDrafts";
import { commandMatches } from "../commandRows";
import type { CommandKeys } from "../keyHints";
import { isHeldEntry, pagedIndex, panelCardTitle, type StackEntry } from "../stack";
import { useShellStore } from "../store";
import { CardListFilterField } from "./CardListFilterField";
import { litAmong } from "./cardListFilter";
import "./cardList.css";

/**
 * The card list (design skill CardStack, "The list view"): a 48 px head with
 * the title, the filter and put-every-card-aside button, the entries the
 * stack holds (one 44 px row each in the pager's order), and the cards put
 * aside folded at its foot. The filter and the head's minus are Tab stops
 * before the listbox; F6 lands on the listbox's lit row (`cardIndex`), so the
 * window's card commands act on it, and opening a row shows that entry in
 * front of the list. Words typed in the filter leave only the rows, put aside
 * ones too, that hold them all, and the resting list keeps `cardIndex` on a
 * row it still draws.
 */
export type CardListProps = {
  entries: readonly StackEntry[];
  aside: readonly Card[];
  lit: number;
  unreadIds: readonly string[];
  workingIds?: readonly string[];
  width: number;
  /** The list itself is in front, no entry open over it: it takes the keyboard and the pointer. */
  resting: boolean;
  /**
   * The list stands in a column of its own beside the card (docs/renderer.md,
   * "Side-by-side views"): always in reach, it takes the keyboard only when
   * the column is asked to, and the column, not the list, is the window's part.
   */
  column?: boolean;
  minimizeAllKeys?: CommandKeys;
  /** The key that reaches the filter: the resting list's, where Find in this card has no card to search. */
  filterKeys?: CommandKeys;
  onLight: (index: number) => void;
  onOpen: (index: number) => void;
  onPutAside: (entry: StackEntry) => void;
  onPutAllAside: () => void;
  onDone: (card: Card) => void;
  onBringBack: (card: Card) => void;
};

const HEAD_HEIGHT = 48;
const ROW_HEIGHT = 44;
/** Two 28 px buttons and their gap: the time and the quick actions share it, so nothing moves. */
const QUICK_WIDTH = 28 * 2 + 4;
/** Open, the cards put aside scroll past this many rows, so the waiting rows above keep room. */
const ASIDE_ROWS_SHOWN = 4;
/** The "N put aside" line that folds and opens them. */
const ASIDE_LINE_HEIGHT = 36;
/** Above and below the waiting rows, `--space-1`: a number, so the rows' least room can count it. */
const ROWS_PADDING = 4;
/** The whole surface's cap: it never reaches over the pager under it. */
const SURFACE_MAX = `min(60vh, 528px, ${CARD_MAX_HEIGHT})`;
/** Inside the surface's cap, under its two 1 px borders and the head with its 1 px line. */
const ROOM_UNDER_HEAD = `(${SURFACE_MAX} - ${2 + HEAD_HEIGHT + 1}px)`;

/** The note's own acknowledgement, when it is the only thing the card asks. */
const doneOf = (card: Card) =>
  card.actions.length === 0 && card.noteDone ? wordedNoteDone(card.noteDone) : undefined;

/** A row the keyboard can light: an entry by its place in the stack, or a card put aside by its id. */
type Choice = number | string;

/** Whether a row holds every word typed: in its title, its key or projects, who sent it, or its kind. */
function rowMatches(entry: StackEntry, words: string): boolean {
  if (isHeldEntry(entry)) {
    const { title, key } = heldHeading(entry);
    return commandMatches(title, words, [key]);
  }
  const { title, key, projects = [], chip } = cardRow(entry, cardTaskOf(entry));
  // A crewmate's row writes its task's key, not its sender, so only the start
  // of that word finds it: the "mate" in "first mate" is no crewmate's.
  const crewmate = m.shellConversationCrewmate().toLowerCase();
  const rest = firstmateOwnCard(entry)
    ? words
    : words
        .split(/\s+/)
        .filter((word) => !crewmate.startsWith(word.toLowerCase()))
        .join(" ");
  return commandMatches(title, rest, [key, ...projects, chip.label]);
}

/** When a card arrived: the time today, the date before. */
function arrived(at: number, now = Date.now()): string {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return at >= day.getTime()
    ? formatTime(at, { hour: "numeric", minute: "2-digit" })
    : formatDate(at, { month: "short", day: "numeric" });
}

/** A held view's row: its own heading as the title, and the task it shows, if any. */
function heldHeading(entry: StackEntry): Omit<RowFacts, "chip" | "projects"> {
  const task = (id: string | undefined) => (id ? taskKeyIndex.byId(id) : undefined);
  const of = (heading: string, id: string | undefined) => ({
    key: task(id)?.key ?? "",
    title: heading,
    about: task(id),
  });
  if (entry.recordTaskId) return of(m.uiCardTaskRecord(), entry.recordTaskId);
  if (entry.browserTaskId) return of(m.cardBrowserWord(), entry.browserTaskId);
  if (entry.crewmateTaskId) return of(m.taskTabCrewmate(), entry.crewmateTaskId);
  if (entry.restartLock)
    return of(m.secretsRestartTitle({ computer: entry.restartLock.computer }), undefined);
  if (entry.panelCard) return of(panelCardTitle(entry.panelCard), undefined);
  return of(entry.title || m.cardPastMeta(), undefined);
}

const minusIcon = <path d="M5 12h14" />;
const checkIcon = <path d="m5 12.5 4.5 4.5L19 7.5" />;
const icon = (path: React.ReactNode) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {path}
  </svg>
);

export type RowMark = "working" | "unread" | "none";

/** Which dot a row's left cell draws (INF-9455): working wins over unread. */
export function rowMark(working: boolean, unread: boolean): RowMark {
  if (working) return "working";
  if (unread) return "unread";
  return "none";
}

function WorkingDot({ id }: { id: string }) {
  const label = m.uiCardListWorking();
  const rest = useRestLabel(label, { fact: true });
  return (
    <span
      id={id}
      data-list-row-dot="working"
      {...rest}
      style={{
        ...DOT_CELL,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 6,
        height: 6,
      }}
    >
      <StatusDot tone="busy" label={label} nativeTitle={false} />
    </span>
  );
}

export function CardList({
  entries,
  aside,
  lit,
  unreadIds,
  workingIds = [],
  width,
  resting,
  column = false,
  minimizeAllKeys,
  filterKeys,
  onLight,
  onOpen,
  onPutAside,
  onPutAllAside,
  onDone,
  onBringBack,
}: CardListProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [asideUnfolded, setAsideUnfolded] = useState(false);
  const [words, setWords] = useState("");
  const [litAside, setLitAside] = useState<string | null>(null);
  // As the whole list stood when the first letter came: while words narrow
  // it, its head, its foot and its titles stay where they were.
  const [whole, setWhole] = useState({ height: 0, keyColumn: "0px" });
  const filtering = words.trim() !== "";
  // The rows drawn read the board for themselves; the filter also reads it for the rows it hides.
  useEffect(() => (filtering ? taskKeyIndex.hold() : undefined), [filtering]);
  useSyncExternalStore(taskKeyIndex.subscribe, taskKeyIndex.version, taskKeyIndex.version);
  const matching = (typed: string) =>
    entries.flatMap((entry, index) => (rowMatches(entry, typed) ? [index] : []));
  const shown = filtering ? matching(words) : entries.map((_entry, index) => index);
  const asideShown = filtering ? aside.filter((card) => rowMatches(card, words)) : aside;
  const asideOpen = filtering || asideUnfolded;
  const rowId = useId();
  const optionId = (choice: Choice) => `${rowId}-${choice}`;
  const litIndex = Math.max(0, Math.min(lit, entries.length - 1));
  const litId = entries[litIndex]?.id;
  // ↓ and ↑ go through the waiting rows, and while filtering on through the cards put aside.
  const choices: Choice[] = [...shown, ...(filtering ? asideShown.map((card) => card.id) : [])];
  // In a column of its own the lit row is the card beside it, so while words
  // hide that row none is lit, and ↓, ↑ or Enter goes to a match.
  const choice: Choice | null =
    litAside !== null && choices.includes(litAside)
      ? litAside
      : shown.includes(litIndex)
        ? litIndex
        : column
          ? null
          : (choices[0] ?? null);
  const litOption = choice === null ? undefined : optionId(choice);
  // On a page too short for every row, the waiting rows keep one row and the
  // opened fold its line and one row, each scrolling the rest, so neither
  // list shuts the other out; the room left goes to the fold's rows first,
  // up to their four.
  const waitingLeast = entries.length > 0 ? ROW_HEIGHT + ROWS_PADDING * 2 : 0;
  const foldLine = asideShown.length > 0 ? ASIDE_LINE_HEIGHT + 1 : 0;
  const foldHeight =
    foldLine + (asideOpen ? Math.min(asideShown.length, ASIDE_ROWS_SHOWN) * ROW_HEIGHT : 0);

  // The list takes the keyboard as it comes forward, unless something
  // outside the stage holds it (the message box, a panel).
  const wasResting = useRef(false);
  useLayoutEffect(() => {
    const came = resting && !column && !wasResting.current;
    wasResting.current = resting;
    if (!came) return;
    const focused = document.activeElement;
    const free =
      focused === null ||
      focused === document.body ||
      focused.closest("[data-card-layer]") !== null ||
      focused.closest("[inert]") !== null;
    if (free) listRef.current?.focus({ preventScroll: true });
  }, [resting, column]);

  // Its words last as long as the list is in front: a card opened over it, whatever opened it, ends them.
  const inReach = resting || column;
  useLayoutEffect(() => {
    if (!inReach) setWords("");
  }, [inReach]);

  // The window's card commands act on `cardIndex`, so where a page key, a
  // card leaving or one arriving puts it on a row the filter hides, it moves
  // on to one the filter shows before anything is drawn.
  const last = useRef({ index: litIndex, id: litId });
  useLayoutEffect(() => {
    const from = last.current;
    last.current = { index: litIndex, id: litId };
    if (litId !== from.id) setLitAside(null);
    if (!resting || !filtering) return;
    const to = litAmong(shown, litIndex, from.index, entries.length);
    if (to !== null && to !== litIndex) onLight(to);
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: words typed or cleared move the lit row too.
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const row =
      surface?.querySelector("[data-list-row-lit]") ?? surface?.querySelector('[role="option"]');
    row?.scrollIntoView({ block: "nearest" });
  }, [choice, words]);

  // Commands, messages, calls and panels read from here which card the filter hides.
  const filterLit =
    resting && filtering ? (typeof choice === "number" ? entries[choice]?.id : null) : undefined;
  useLayoutEffect(() => useShellStore.setState({ listFilterLit: filterLit }), [filterLit]);
  useLayoutEffect(() => () => useShellStore.setState({ listFilterLit: undefined }), []);

  const light = (to: Choice) => {
    setLitAside(typeof to === "string" ? to : null);
    if (typeof to === "number" && to !== litIndex) onLight(to);
  };

  const narrow = (typed: string) => {
    const surface = surfaceRef.current;
    if (!filtering && surface)
      setWhole({
        height: surface.offsetHeight,
        keyColumn: getComputedStyle(surface).gridTemplateColumns.split(" ")[KEY_TRACK] ?? "0px",
      });
    setWords(typed);
    setLitAside(null);
    // In a column of its own a lit row's card shows beside the list at once,
    // so there typing leaves the card being read and ↓ or ↑ goes to a match.
    const first = typed.trim() && resting ? matching(typed)[0] : undefined;
    if (first !== undefined) onLight(first);
  };

  const open = (to: Choice) => {
    const card = aside.find((candidate) => candidate.id === to);
    setWords("");
    if (card) onBringBack(card);
    else if (typeof to === "number") onOpen(to);
  };

  // ↓ and ↑ go round past either end, as the pager's arrows do (INF-4541),
  // so neither they nor a key given Move down or Move up, which presses
  // them, dead-ends on the first or last row.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    // In the filter these keys edit its words.
    const typing = event.currentTarget === filterRef.current;
    const at = choice !== null ? choices.indexOf(choice) : event.key === "ArrowUp" ? 0 : -1;
    const to =
      event.key === "ArrowDown"
        ? pagedIndex(at, choices.length, 1)
        : event.key === "ArrowUp"
          ? pagedIndex(at, choices.length, -1)
          : event.key === "Home" && !typing
            ? 0
            : event.key === "End" && !typing
              ? choices.length - 1
              : null;
    if (to !== null) {
      event.preventDefault();
      const next = choices[to];
      if (next !== undefined && next !== choice) light(next);
      return;
    }
    if (event.key === "Enter" || (event.key === " " && !typing)) {
      event.preventDefault();
      const first = choice ?? choices[0];
      if (first !== undefined) open(first);
      return;
    }
    if (event.key === "Escape" && (typing || words !== "")) {
      // One Esc clears the words, the next leaves the filter, and neither does anything else.
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      if (words !== "") setWords("");
      else listRef.current?.focus({ preventScroll: true });
    }
  };

  return (
    <div
      data-card-list=""
      data-card-list-resting={resting ? "" : undefined}
      data-card-list-filtering={filtering ? "" : undefined}
      inert={!resting && !column}
      aria-hidden={resting || column ? undefined : true}
      // The stage's depth wrapper moves the list (`CardLayer`); this only
      // keeps the keyboard and readers off it while an entry is open.
      style={{ width, maxWidth: "100%" }}
    >
      <div
        ref={surfaceRef}
        data-card-list-surface=""
        style={{
          display: "grid",
          gridTemplateColumns: listColumns(filtering ? whole.keyColumn : "0px"),
          // The head, the waiting rows, and the fold, each its own height:
          // the two lists' caps below share the room. A 1fr track under the
          // max-height alone left the fold short of its four rows. Narrowed,
          // the surface keeps its height and the fold its place at the foot.
          gridTemplateRows: filtering ? "auto minmax(0, 1fr) auto" : "auto auto auto",
          minHeight: filtering ? `min(${whole.height}px, ${SURFACE_MAX})` : undefined,
          columnGap: "var(--space-3)",
          boxSizing: "border-box",
          // The whole surface, its fold included, keeps within the room the
          // stage gives a card, so on a short window it never reaches over
          // the pager under it.
          maxHeight: SURFACE_MAX,
          background: "var(--acrylic-bg)",
          border: "1px solid var(--acrylic-border)",
          borderRadius: "var(--radius-l)",
          boxShadow: "var(--acrylic-shadow)",
          overflow: "hidden",
        }}
      >
        <div style={SPAN_ALL}>
          <CardListHead
            minimizeAllKeys={minimizeAllKeys}
            onPutAllAside={onPutAllAside}
            filtering={filtering}
          >
            <CardListFilterField
              ref={filterRef}
              words={words}
              shown={choices.length}
              total={entries.length + aside.length}
              keys={filterKeys}
              controls={asideOpen ? `${rowId}-waiting ${rowId}-aside` : `${rowId}-waiting`}
              lit={litOption}
              onWords={narrow}
              onKeyDown={onKeyDown}
            />
          </CardListHead>
        </div>
        <div
          ref={listRef}
          id={`${rowId}-waiting`}
          role="listbox"
          tabIndex={0}
          aria-label={m.uiCardListLabel()}
          aria-activedescendant={typeof choice === "number" ? litOption : undefined}
          onKeyDown={onKeyDown}
          // The resting list is the window's card part: F6 lands on it, at its lit row.
          data-window-region={resting && !column ? "card" : undefined}
          data-column-start={column ? "" : undefined}
          data-card-list-rows=""
          style={{
            ...ROWS_OF_COLUMNS,
            gridRow: 2,
            boxSizing: "border-box",
            maxHeight: `max(${waitingLeast}px, calc(${ROOM_UNDER_HEAD} - ${foldHeight}px))`,
            ...SCROLLS_DOWN_ONLY,
            outline: "none",
            padding: `${ROWS_PADDING}px 0`,
          }}
        >
          {entries.map(
            (entry, index) =>
              shown.includes(index) && (
                <ListRow
                  key={entry.id}
                  id={optionId(index)}
                  entry={entry}
                  index={index}
                  lit={index === choice}
                  fresh={unreadIds.includes(entry.id)}
                  working={workingIds.includes(entry.id)}
                  onPress={() => open(index)}
                  onPutAside={() => onPutAside(entry)}
                  onDone={onDone}
                />
              ),
          )}
        </div>
        {filtering && shown.length === 0 && (
          <p role="status" data-card-list-filter-none="" style={noneMatch}>
            {asideShown.length > 0
              ? m.uiCardListFilterAside()
              : m.uiCardListFilterNone({ words: words.trim() })}
          </p>
        )}
        {asideShown.length > 0 && (
          <div
            data-card-list-aside=""
            style={{ ...ROWS_OF_COLUMNS, borderTop: "1px solid var(--line-1)" }}
          >
            <button
              type="button"
              aria-expanded={asideOpen}
              // Its matches stay in reach while words are typed.
              disabled={filtering}
              onClick={() => setAsideUnfolded((unfolded) => !unfolded)}
              style={{
                all: "unset",
                ...SPAN_ALL,
                boxSizing: "border-box",
                display: "flex",
                alignItems: "center",
                gap: "var(--space-2)",
                width: "100%",
                height: ASIDE_LINE_HEIGHT,
                padding: "0 var(--space-4)",
                cursor: filtering ? "default" : "pointer",
                fontSize: "var(--text-xs)",
                color: filtering ? "var(--fg-1)" : "var(--fg-3)",
              }}
            >
              <svg
                width="10"
                height="10"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                aria-hidden="true"
                style={{
                  transform: asideOpen ? "rotate(90deg)" : "none",
                  transition: "transform var(--dur-fast) var(--ease-out)",
                }}
              >
                <path d="m9 6 6 6-6 6" />
              </svg>
              {m.uiCardListAside({ count: asideShown.length })}
            </button>
            {asideOpen && (
              <div
                id={`${rowId}-aside`}
                {...(filtering
                  ? {
                      role: "listbox",
                      "aria-label": m.uiCardListAside({ count: asideShown.length }),
                    }
                  : {})}
                data-card-list-aside-rows=""
                style={{
                  ...ROWS_OF_COLUMNS,
                  maxHeight: `clamp(${ROW_HEIGHT}px, calc(${ROOM_UNDER_HEAD} - ${waitingLeast + foldLine}px), ${ASIDE_ROWS_SHOWN * ROW_HEIGHT}px)`,
                  ...SCROLLS_DOWN_ONLY,
                }}
              >
                {asideShown.map((card) => (
                  <AsideRow
                    key={card.id}
                    id={optionId(card.id)}
                    card={card}
                    lit={filtering ? card.id === choice : undefined}
                    working={workingIds.includes(card.id)}
                    onPress={() => open(card.id)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

type RowFacts = {
  chip: { label: string; tone: BadgeTone };
  key: string;
  /** A first mate card's projects' keys, read before its key (#311). */
  projects?: readonly string[];
  title: string;
  /** The task it shows, for its priority mark; none for a card about no task. */
  about?: { priority: number; status: string } | undefined;
};

/**
 * What a card's row says: its kind, its task's key or the first mate after
 * the projects it is about, and its own title.
 */
function cardRow(card: Card, task: ReturnType<typeof cardTaskOf>): RowFacts {
  const firstmate = firstmateOwnCard(card);
  return {
    chip: cardKindChip(card.ended ? "ended" : cardPresentation(card)),
    key: firstmate ? m.crewmateFirstmate() : (task?.key ?? ""),
    ...(firstmate && card.projects
      ? { projects: card.projects.map((project) => project.key) }
      : {}),
    title: card.title,
    about: firstmate ? undefined : task,
  };
}

const useCardRow = (card: Card): RowFacts => cardRow(card, useCardTask(card) ?? undefined);

/**
 * A row's key as text (a row is one control): a task's key in its split
 * look, or a first mate card's projects in the project part's look, as its
 * head reads them (`CardProjectParts`), then First mate.
 */
function RowKey({ facts }: { facts: Pick<RowFacts, "key" | "projects"> }) {
  if (!facts.projects) return <TaskKeyText>{facts.key}</TaskKeyText>;
  const shown = facts.projects.slice(0, HEAD_PROJECTS_SHOWN);
  const strong = { color: "var(--fg-1)", fontWeight: 500 } as const;
  return (
    <span data-card-list-projects="">
      {shown.map((key, index) => (
        <span key={key}>
          {index > 0 && FACT_GAP}
          <span data-project-key-part={key} style={strong}>
            {key}
          </span>
        </span>
      ))}
      {projectsLead(facts.projects).slice(projectsLead(shown).length)}
      {`${FACT_GAP}${facts.key}`}
    </span>
  );
}

/**
 * The slot at the head of a row's key cell holding the priority mark of the
 * task it is about (design skill TaskPriorityMark). Every row draws the slot
 * and `cardList.css` gives it room only while some row holds a mark, so keys
 * and titles stay in line down the list.
 */
function RowPriority({ facts }: { facts: Pick<RowFacts, "about"> }) {
  return (
    <span data-list-row-mark="">{facts.about && <TaskPriorityMark task={facts.about} />}</span>
  );
}

/** The key column's least width: `INF-9854` and First mate fit it, so a usual list's titles stay put. */
const KEY_WIDTH = 72;

/** The words a first mate card's row puts before First mate, as its head does (#311). */
function projectsLead(projects: readonly string[]): string {
  const shown = projects.slice(0, HEAD_PROJECTS_SHOWN);
  const more = projects.length - shown.length;
  return [...shown, ...(more > 0 ? [m.cardHeadMoreProjects({ count: String(more) })] : [])].join(
    FACT_GAP,
  );
}

/** The kind chip's column fits the widest chip, so every row's key and title line up. */
const CHIP_WIDTH = 104;

/**
 * The surface's columns, which every row takes as a subgrid: the key column
 * is as wide as the widest key of the rows drawn, measured in whatever font
 * and script draws it, so a first mate row's projects and First mate stay
 * whole and every title starts in line; `keyLeast` keeps it from narrowing
 * while a filter hides its widest. A folded card put aside draws no row,
 * so it widens nothing. With the 12 px gap after it, the first track is a
 * row's 16 px start; the last, after its gap, is its 12 px end. A subgrid
 * row takes no padding of its own: Chromium adds it to the fixed edge
 * tracks' items, which then overlap their neighbours.
 */
const listColumns = (keyLeast: string) =>
  [
    "calc(var(--space-4) - var(--space-3))",
    "6px",
    `${CHIP_WIDTH}px`,
    `minmax(max(${keyLeast}, ${KEY_WIDTH}px + var(--card-list-mark, 0px)), max-content)`,
    "minmax(0, 1fr)",
    `${QUICK_WIDTH}px`,
    "0px",
  ].join(" ");

/** The key column's place among the tracks above. */
const KEY_TRACK = 3;

const SPAN_ALL: React.CSSProperties = { gridColumn: "1 / -1" };

/**
 * A box of rows that scrolls. Where the system's bars take room, the bar
 * narrows the box by 12 px while its subgrid rows keep the surface's columns,
 * so they overflow sideways by the last column gap, which is empty; showing
 * that overflow would draw a sideways bar over the last row's foot.
 */
const SCROLLS_DOWN_ONLY: React.CSSProperties = { overflowX: "hidden", overflowY: "auto" };

/** A box of rows that takes the surface's columns and passes them on to its rows. */
const ROWS_OF_COLUMNS: React.CSSProperties = {
  ...SPAN_ALL,
  display: "grid",
  gridTemplateColumns: "subgrid",
  alignContent: "start",
};

/** A row's dot sits after the start track. */
const DOT_CELL: React.CSSProperties = { gridColumnStart: 2 };

const rowGrid: React.CSSProperties = {
  ...ROWS_OF_COLUMNS,
  // A row's one track fills its height, so its cells center in the row, not at its top.
  alignContent: "stretch",
  alignItems: "center",
  height: ROW_HEIGHT,
  cursor: "pointer",
  transition: "background-color var(--dur-fast) var(--ease-out)",
};

const ellipsis: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

/** Where nothing waiting matches, over the empty waiting rows. */
const noneMatch: React.CSSProperties = {
  ...SPAN_ALL,
  gridRow: 2,
  margin: 0,
  padding: "var(--space-6) 20px",
  textAlign: "center",
  fontSize: "var(--text-sm)",
  color: "var(--fg-1)",
  overflowWrap: "anywhere",
};

export function CardListHead({
  minimizeAllKeys,
  onPutAllAside,
  filtering = false,
  children,
}: {
  minimizeAllKeys?: CommandKeys;
  onPutAllAside: () => void;
  /**
   * Words narrow the list, so the minus, which puts the hidden cards aside
   * too, is away. Its place stays empty: the filter's clear button would
   * otherwise stand where the minus comes back under the pointer.
   */
  filtering?: boolean;
  /** The filter. */
  children?: React.ReactNode;
}) {
  return (
    <div
      data-card-list-head=""
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "var(--space-3)",
        height: HEAD_HEIGHT,
        paddingInlineStart: 20,
        paddingInlineEnd: 12,
        borderBottom: "1px solid var(--line-1)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--space-4)",
          flex: 1,
          minWidth: 0,
        }}
      >
        <span
          data-card-list-title=""
          style={{
            ...ellipsis,
            minWidth: 0,
            fontSize: "var(--text-md)",
            fontWeight: 500,
            color: "var(--fg-1)",
            letterSpacing: "var(--tracking-display)",
          }}
        >
          {m.uiCardListTitle()}
        </span>
        {children}
      </div>
      {filtering ? (
        <span style={{ width: ICON_BUTTON_SIZE, flexShrink: 0 }} />
      ) : (
        <IconButton
          data-card-list-put-all-aside=""
          label={m.uiCardPutEveryCardAside()}
          restWords={m.uiCardPutEveryCardAsideRest()}
          tone="neutral"
          keys={minimizeAllKeys?.keys}
          aria-keyshortcuts={minimizeAllKeys?.["aria-keyshortcuts"]}
          data-key-command={minimizeAllKeys?.["data-key-command"]}
          onClick={onPutAllAside}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {minusIcon}
          </svg>
        </IconButton>
      )}
    </div>
  );
}

function ListRow({
  id,
  entry,
  index,
  lit,
  fresh,
  working,
  onPress,
  onPutAside,
  onDone,
}: {
  id: string;
  entry: StackEntry;
  index: number;
  lit: boolean;
  fresh: boolean;
  working: boolean;
  onPress: () => void;
  onPutAside: () => void;
  onDone: (card: Card) => void;
}) {
  const held = isHeldEntry(entry);
  const card = useCardRow(entry);
  const heading = held ? heldHeading(entry) : null;
  const done = held ? undefined : doneOf(entry);
  const facts = heading ?? card;
  const newCard = fresh && !held;
  const mark = rowMark(working, newCard);
  const workingId = `${id}-working`;
  // The row's minus is the entry's own corner: a held view's Hide, a card's
  // corner words as its head draws them (an ended card's minus closes it,
  // or puts it aside while something on it is unsent).
  const unsent = useShellStore((s) => !held && endedUnsent(s, entry));
  const leave = held
    ? CARD_LEAVE.record.label
    : unsent
      ? endedAsideCornerOf().label
      : (entry.corner?.label ?? CARD_LEAVE[cardPresentation(entry)].label);
  return (
    // The listbox holds the keyboard (`aria-activedescendant`); the pointer
    // presses a row, and its quick actions are the pointer's alone - the
    // window's commands do the same from the keyboard on the lit row.
    // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox above takes the keys.
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={lit}
      aria-describedby={mark === "working" ? workingId : undefined}
      data-list-index={index}
      data-list-row-id={entry.id}
      data-list-row-new={newCard ? "" : undefined}
      data-list-row-working={working ? "" : undefined}
      data-list-row-lit={lit ? "" : undefined}
      onClick={onPress}
      style={rowGrid}
    >
      {mark === "working" ? (
        <WorkingDot id={workingId} />
      ) : (
        <span
          aria-hidden="true"
          data-list-row-dot={mark === "unread" ? "unread" : undefined}
          style={{
            ...DOT_CELL,
            width: 6,
            height: 6,
            borderRadius: "50%",
            background: mark === "unread" ? "var(--accent)" : "transparent",
          }}
        />
      )}
      <span style={{ display: "inline-flex" }}>
        {!held && (
          <Badge tone={card.chip.tone} dot>
            {card.chip.label}
          </Badge>
        )}
      </span>
      <span
        data-list-row-key=""
        style={{
          ...ellipsis,
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-xs)",
          color: "var(--fg-3)",
        }}
      >
        <RowPriority facts={facts} />
        <RowKey facts={facts} />
      </span>
      <span style={{ ...ellipsis, fontSize: "var(--text-sm)" }}>
        <span
          data-list-row-title=""
          style={{
            color: newCard ? "var(--fg-1)" : "var(--fg-2)",
            fontWeight: newCard ? 500 : 400,
          }}
        >
          {facts.title}
        </span>
      </span>
      <span
        style={{
          position: "relative",
          height: 28,
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
        }}
      >
        {!held && (
          <span
            data-list-row-time=""
            style={{
              // The faded time lies over the quick actions: presses go through it.
              pointerEvents: "none",
              position: "absolute",
              insetInlineEnd: "var(--space-1)",
              fontSize: "var(--text-xs)",
              color: "var(--fg-3)",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {arrived(entry.createdAt)}
          </span>
        )}
        <span
          data-list-row-quick=""
          // The quick actions stay in the page under the time, so the
          // window's Done reaches a note's check on the lit row.
          style={{
            display: "inline-flex",
            gap: 4,
          }}
        >
          {done && (
            <IconButton
              label={done.label}
              size={28}
              tabIndex={-1}
              data-answer-done-control=""
              onClick={(event) => {
                event.stopPropagation();
                onDone(entry);
              }}
            >
              {icon(checkIcon)}
            </IconButton>
          )}
          <IconButton
            label={leave}
            size={28}
            tabIndex={-1}
            data-list-put-aside=""
            onClick={(event) => {
              event.stopPropagation();
              onPutAside();
            }}
          >
            {icon(minusIcon)}
          </IconButton>
        </span>
      </span>
    </div>
  );
}

function AsideRow({
  id,
  card,
  lit,
  working,
  onPress,
}: {
  id: string;
  card: Card;
  /** While filtering, whether the keyboard has it lit; undefined on the whole list, where it is a button. */
  lit: boolean | undefined;
  working: boolean;
  onPress: () => void;
}) {
  const row = useCardRow(card);
  const workingId = useId();
  return (
    <button
      type="button"
      id={id}
      {...(lit === undefined ? {} : { role: "option", "aria-selected": lit, tabIndex: -1 })}
      data-list-row-lit={lit ? "" : undefined}
      data-list-aside-row={card.id}
      data-list-row-working={working ? "" : undefined}
      aria-describedby={working ? workingId : undefined}
      onClick={onPress}
      style={{
        all: "unset",
        boxSizing: "border-box",
        width: "100%",
        ...rowGrid,
        // Inline, since `all` above outranks the stylesheet's lit row.
        background: lit ? "var(--accent-dim)" : "transparent",
        opacity: lit === undefined ? 0.72 : 1,
      }}
    >
      {working ? <WorkingDot id={workingId} /> : <span style={DOT_CELL} />}
      <span style={{ display: "inline-flex" }}>
        <Badge tone={row.chip.tone} dot>
          {row.chip.label}
        </Badge>
      </span>
      <span
        data-list-row-key=""
        style={{
          ...ellipsis,
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-xs)",
          color: "var(--fg-3)",
        }}
      >
        <RowPriority facts={row} />
        <RowKey facts={row} />
      </span>
      <span
        style={{
          ...ellipsis,
          fontSize: "var(--text-sm)",
          color: lit === undefined ? "var(--fg-2)" : "var(--fg-1)",
        }}
      >
        {row.title}
      </span>
      <span
        style={{
          textAlign: "end",
          paddingInlineEnd: "var(--space-1)",
          fontSize: "var(--text-xs)",
          color: "var(--fg-3)",
        }}
      >
        {arrived(card.createdAt)}
      </span>
    </button>
  );
}
