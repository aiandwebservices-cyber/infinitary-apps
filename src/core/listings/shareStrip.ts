import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { formatNumber } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import {
  type SettledHow,
  SHARE_AGREEMENT_FIELD,
  SHARE_AGREEMENT_VALUE,
  type ShareAskFacts,
  type SharedFile,
  shareVersion,
  type VersionFacts,
} from "@shared/listingShare";
import { PANEL_PREVIEW_THEMES, panelPreviewFile } from "@shared/panelPreviewFiles";
import { escapeCardText } from "../orchestrator/cardText";
import { blobOf } from "./shareTree";

/**
 * What a share's click makes public (docs/listing-share.md, "The card"),
 * drawn by the host from the staged files: the account, the repository, the
 * listing and every file whole. A file whose bytes are no longer the ones
 * the ask names throws, so no card ever shows other bytes than it publishes.
 */
export async function shareStrip(share: ShareAskFacts): Promise<string> {
  const { listing, repository, login, registry } = share;
  const back = share.change === "withdraw";
  const rows: [string, string][] = [[m.listingStripAccount(), login]];
  if (repository) {
    const name = `${login}/${repository.name}`;
    rows.push([
      m.listingStripRepository(),
      repository.creates
        ? m.listingStripRepositoryNew({ name })
        : m.listingStripRepositoryHeld({ name }),
    ]);
  }
  rows.push([m.listingStripWhere(), m.listingStripPull({ project: registry })]);
  const { version } = share;
  const was = version?.was;
  if (was !== undefined)
    rows.push([
      m.listingStripVersion(),
      m.listingStripVersionAfter({ version: shareVersion(listing), was }),
    ]);
  if (version?.note) rows.push([m.listingStripVersionNote(), version.note]);
  const list = (label: string, items: readonly string[] | undefined) =>
    items?.length
      ? `<p>${escapeCardText(label)}</p><ul>${items.map((item) => `<li class="inf-mono">${escapeCardText(item)}</li>`).join("")}</ul>`
      : "";
  const drawn = new Map(
    await Promise.all(
      (share.files ?? []).map(
        async (file) => [file.path, await fileStrip(share, file, was === undefined)] as const,
      ),
    ),
  );
  const listed = listingStrip(share);
  return [
    '<div class="inf-call" data-inf-call="write" data-inf-call-share>',
    `<div class="inf-call-k">${escapeCardText(back ? m.listingStripBackHeading() : m.listingStripHeading())}</div>`,
    '<dl class="inf-grants">',
    ...rows.map(
      ([label, value]) => `<dt>${escapeCardText(label)}</dt><dd>${escapeCardText(value)}</dd>`,
    ),
    "</dl>",
    was === undefined ? listed : "",
    pictureStrip(share),
    was === undefined
      ? share.files
        ? `<p>${escapeCardText(m.listingStripFiles())}</p>${[...drawn.values()].join("")}`
        : ""
      : changedStrip(share, drawn),
    version ? besideStrip(version, share, drawn) : "",
    list(m.listingStripRemoved(), share.removed),
    was === undefined ? "" : sameStrip(was, share, drawn) + listed,
    list(m.listingStripMeantPublic(), share.meantPublic),
    share.agreement ? agreementStrip(share.agreement) : "",
    `<p class="inf-muted">${escapeCardText(back ? m.listingStripBackNote() : m.listingStripNote())}</p>`,
    "</div>",
  ].join("");
}

/** The listing whole: in the open where its words are new to everyone, else folded under its name. */
function listingStrip({ listing, repository, registry, version }: ShareAskFacts): string {
  const words = escapeCardText(m.listingStripListing());
  const whole = [
    `<pre data-inf-call-body>${escapeCardText(JSON.stringify(listing, null, 2))}</pre>`,
    repository?.creates ? `<p class="inf-muted">${escapeCardText(m.listingStripNumber())}</p>` : "",
    `<p>${escapeCardText(m.listingStripFork({ project: registry }))}</p>`,
  ].join("");
  return version?.was === undefined || version.reworded
    ? `<p>${words}</p>${whole}`
    : `<details><summary>${words}</summary>${whole}</details>`;
}

const bullets = (items: readonly string[]) =>
  items.length > 0 ? `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>` : "";
const heading = (words: string) =>
  `<p style="margin-top:var(--space-3)">${escapeCardText(words)}</p>`;
const named = (path: string) => `<span class="inf-mono">${escapeCardText(path)}</span>`;

/** What changed in words, then each file it touched, whole: never a file's lines before and after. */
function changedStrip(
  { files, version }: ShareAskFacts,
  drawn: ReadonlyMap<string, string>,
): string {
  const touched = (files ?? []).filter(({ change }) => change !== "same");
  return [
    heading(m.listingStripChanged()),
    bullets((version?.changed ?? []).map(escapeCardText)),
    ...touched.map(({ path }) => drawn.get(path)),
  ].join("");
}

/** What the version makes of the copy on GitHub and of the person's own, each only where it has something to say. */
function besideStrip(
  { github, settled = [], leftOut = [] }: VersionFacts,
  { files }: ShareAskFacts,
  drawn: ReadonlyMap<string, string>,
): string {
  const part = (label: string, inside: string) => (inside ? heading(label) + inside : "");
  const whole = new Set(files?.filter(({ change }) => change === "same").map(({ path }) => path));
  const held = new Set(files?.map(({ path }) => path));
  const kept = (github?.files ?? []).map((path) => {
    if (whole.has(path)) return drawn.get(path);
    const gone = held.has(path) ? "" : ` ${escapeCardText(m.listingStripFileGone())}`;
    return `<p>${named(path)}${gone}</p>`;
  });
  const settle = (how: SettledHow) =>
    bullets(
      settled
        .filter((one) => one.how === how)
        .map(({ path, words }) => `${named(path)} ${escapeCardText(words)}`),
    );
  return [
    part(
      m.listingStripGithubKept(),
      bullets(
        (github?.changes ?? []).map(({ words, by }) =>
          escapeCardText(by ? m.listingStripGithubBy({ words, by }) : words),
        ),
      ) + kept.join(""),
    ),
    part(m.listingStripClash(), settle("clash")),
    part(m.listingStripUndone(), settle("undone")),
    part(m.listingStripNotIn(), settle("behind")),
    part(
      m.listingStripLeftOut(),
      bullets(
        leftOut.map(({ words, files }) =>
          [...words.map(escapeCardText), files.map(named).join(", ")].join(" "),
        ),
      ),
    ),
  ].join("");
}

/** The files nobody touched since the last version, folded to their count. */
function sameStrip(
  was: string,
  { files, version }: ShareAskFacts,
  drawn: ReadonlyMap<string, string>,
): string {
  const told = new Set(version?.github?.files);
  const same = (files ?? []).filter(({ path, change }) => change === "same" && !told.has(path));
  if (same.length === 0) return "";
  return `<details><summary>${escapeCardText(m.listingStripSame({ was, count: same.length }))}</summary>${same.map(({ path }) => drawn.get(path)).join("")}</details>`;
}

/**
 * A panel's own two pictures in the open, since they are how everyone meets it; each is still among
 * the files. A version whose pictures are the last one's shows them there alone.
 */
function pictureStrip({ files, listing, version }: ShareAskFacts): string {
  const words = { dark: m.settingsAppearanceThemeDark, light: m.settingsAppearanceThemeLight };
  const shots = PANEL_PREVIEW_THEMES.flatMap((theme) => {
    const picture = files?.find((file) => file.path === panelPreviewFile(theme))?.picture;
    return picture ? [{ picture, theme }] : [];
  });
  const redrawn = files?.some(
    ({ picture, change }) => change !== "same" && shots.some((shot) => shot.picture === picture),
  );
  if (listing.kind !== "panel" || shots.length === 0) return "";
  if (version?.was !== undefined && !redrawn) return "";
  return [
    `<p>${escapeCardText(m.listingStripPictures())}</p><div class="inf-grid" data-inf-share-pictures style="grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr))">`,
    ...shots.map(
      ({ picture, theme }) =>
        `<figure><img src="${escapeCardText(picture)}" alt="${escapeCardText(m.communityPictureOf({ name: listing.name }))}"><figcaption>${escapeCardText(words[theme]())}</figcaption></figure>`,
    ),
    "</div>",
  ].join("");
}

const CHANGE_WORDS: Record<SharedFile["change"], () => string> = {
  new: m.listingStripFileNew,
  changed: m.listingStripFileChanged,
  same: m.listingStripFileSame,
};

async function fileStrip(
  share: ShareAskFacts,
  file: SharedFile,
  /** Whether the row says what the file is; under a heading that says so it goes unsaid. */
  marked: boolean,
): Promise<string> {
  const bytes = await readFile(join(share.dir, "files", share.listing.id, file.path));
  // i18n-exempt: served to the crewmate as its card's refusal
  if (blobOf(bytes) !== file.blob)
    throw new Error(`Card refused: ${file.path} changed since it was drafted. Draft it again.`);
  const path = escapeCardText(file.path);
  const body = file.picture
    ? `<img src="${escapeCardText(file.picture)}" alt="${path}">`
    : `<pre data-inf-share-file="${path}">${escapeCardText(bytes.toString("utf8"))}</pre>`;
  const mark =
    marked || file.change === "new"
      ? ` <span class="inf-muted">${escapeCardText(CHANGE_WORDS[file.change]())}</span>`
      : "";
  return `<details><summary><span class="inf-mono">${path}</span>${mark}</summary>${body}</details>`;
}

function agreementStrip({ version, text }: NonNullable<ShareAskFacts["agreement"]>): string {
  return [
    `<fieldset data-inf-options-only><legend>${escapeCardText(m.listingStripAgreement())}</legend>`,
    `<label><input type="checkbox" name="${SHARE_AGREEMENT_FIELD}" value="${SHARE_AGREEMENT_VALUE}" required> ${escapeCardText(m.listingStripAgreementTick({ version: formatNumber(version) }))}</label>`,
    `<details><summary>${escapeCardText(m.listingStripAgreementRead())}</summary><pre>${escapeCardText(text)}</pre></details>`,
    "</fieldset>",
  ].join("");
}
