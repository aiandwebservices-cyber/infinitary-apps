import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { reportSummary } from "@shared/feed";
import type { CopyState, ShareItem } from "@shared/listingShare";
import { cutText } from "@shared/textCut";
import { workingTree } from "../personal/liveWorkspace";
import { git } from "../workspace/git";
import type { CopyFiles } from "./copyStands";
import { blobBytes, blobOf } from "./shareTree";

/**
 * The person's own copy of a shared item, read through the personal
 * workspace's git (docs/listing-share.md, "Linked copies"): its files now or
 * at an earlier time, and the turns that changed them since. Every state is
 * one git tree, so what is on disk and what an old commit held compare alike.
 */

/** A report may run to pages and a commit message is anyone's text, so a line takes no more of either than this. */
export const CHANGE_WORDS_MAX = 240;

/** An item's folder below the workspace, as git names it. */
export type ItemPlace = { workspaceDir: string; path: string; kind: ShareItem["kind"] };

export type OwnChange = {
  commit: string;
  words: string;
  at: number;
  files: string[];
  /** The task that made it, as the panel's own stamp named it then. */
  taskId?: string;
};

/**
 * A panel's manifest without `origin`, which the app writes itself as each
 * task takes the panel (`stampOrigin`), laid out as that write lays it out.
 */
export function withoutStamp(text: string): string {
  try {
    const manifest: unknown = JSON.parse(text);
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return text;
    const { origin: _origin, ...own } = manifest as Record<string, unknown>;
    return `${JSON.stringify(own, null, 2)}\n`;
  } catch {
    return text;
  }
}

export const isStamped = (kind: ShareItem["kind"], path: string) =>
  kind === "panel" && path === "manifest.json";

/** One file of a kept tree, or undefined where the tree has none. */
export async function fileIn(
  { workspaceDir, kind }: ItemPlace,
  tree: string,
  path: string,
): Promise<string | undefined> {
  const text = await git(workspaceDir, ["cat-file", "blob", `${tree}:${path}`], {
    trim: false,
  }).catch(() => undefined);
  return text !== undefined && isStamped(kind, path) ? withoutStamp(text) : text;
}

/** One file's own bytes in a kept tree, a panel's manifest without the app's stamp. */
export async function bytesIn(
  place: ItemPlace,
  tree: string,
  path: string,
  scratchDir: string,
): Promise<Buffer | undefined> {
  if (isStamped(place.kind, path)) {
    const text = await fileIn(place, tree, path);
    return text === undefined ? undefined : Buffer.from(text);
  }
  const blob = await git(place.workspaceDir, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${tree}:${path}`,
  ]).catch(() => undefined);
  return blob ? blobBytes(place.workspaceDir, blob, scratchDir) : undefined;
}

async function filesOf(place: ItemPlace, tree: string): Promise<CopyFiles> {
  const said = await git(place.workspaceDir, ["ls-tree", "-r", "-z", tree], { trim: false });
  const files: Record<string, string> = {};
  for (const entry of said.split("\0")) {
    const [, blob, path] = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(entry) ?? [];
    // What a share leaves out too (`copyPlainTree`).
    if (!blob || !path || path.split("/").includes("node_modules")) continue;
    files[path] = isStamped(place.kind, path)
      ? blobOf(Buffer.from((await fileIn(place, tree, path)) ?? ""))
      : blob;
  }
  return files;
}

/** Keeps a tree no commit may hold, so git's cleanup never takes a saved state's files. */
async function hold(workspaceDir: string, tree: string): Promise<void> {
  await git(workspaceDir, ["update-ref", `refs/shared-copies/${tree}`, tree]);
}

/** The item as its files are now, or null when they cannot be read. */
export async function ownNow(place: ItemPlace, scratchIndex: string): Promise<CopyState | null> {
  const { workspaceDir, path } = place;
  const tree = await workingTree(workspaceDir, path, scratchIndex);
  if (tree === null) return null;
  // A workspace whose first commit could not happen has no history to compare with.
  const commit = await git(workspaceDir, ["rev-parse", "--verify", "HEAD"]).catch(() => null);
  if (commit === null) return null;
  return { commit, tree, files: await filesOf(place, tree) };
}

/** `ownNow`, with its files held for as long as the workspace lives. */
export async function ownSaved(place: ItemPlace, scratchIndex: string): Promise<CopyState | null> {
  const state = await ownNow(place, scratchIndex);
  if (state) await hold(place.workspaceDir, state.tree);
  return state;
}

/**
 * `now` with each of `files` as `was` has it, so what a version left behind
 * still counts as changed since. The one tree holds both, as every state is.
 */
export async function ownBehind(
  place: ItemPlace,
  was: CopyState,
  now: CopyState,
  files: readonly string[],
  scratchIndex: string,
): Promise<CopyState> {
  if (files.length === 0) return now;
  const { workspaceDir } = place;
  const env = { GIT_INDEX_FILE: scratchIndex };
  const run = (...args: string[]) => git(workspaceDir, args, { env });
  await mkdir(dirname(scratchIndex), { recursive: true });
  try {
    await run("read-tree", now.tree);
    for (const path of files) {
      const held = await run("--literal-pathspecs", "ls-tree", "-z", was.tree, "--", path);
      const [, mode, blob] = /^(\d+) blob ([0-9a-f]+)\t/.exec(held) ?? [];
      if (mode && blob)
        await run("update-index", "--add", "--replace", "--cacheinfo", mode, blob, path);
      else await run("update-index", "--force-remove", "--", path);
    }
    const tree = await run("write-tree");
    await hold(workspaceDir, tree);
    const behind = Object.fromEntries(files.map((path) => [path, levelAt(was, path)]));
    return { commit: now.commit, tree, files: await filesOf(place, tree), behind };
  } finally {
    await rm(scratchIndex, { force: true });
  }
}

/** The commit one file of a saved state was last level at. */
const levelAt = ({ commit, behind }: CopyState, path: string) =>
  behind && Object.hasOwn(behind, path) ? (behind[path] as string) : commit;

/** The item as the workspace's history held it at `at`, or null when it had none yet. */
export async function ownAt(place: ItemPlace, at: number): Promise<CopyState | null> {
  const { workspaceDir, path } = place;
  try {
    const before = `--before=${new Date(at).toISOString()}`;
    const commit = await git(workspaceDir, ["rev-list", "-1", before, "HEAD"]);
    if (!commit) return null;
    const tree = await git(workspaceDir, ["rev-parse", "--verify", `${commit}:${path}`]);
    await hold(workspaceDir, tree);
    return { commit, tree, files: await filesOf(place, tree) };
  } catch {
    return null;
  }
}

/** The turns that changed any of `files` since `state` was saved, newest first, each in its own report's words. */
export async function ownChanges(
  place: ItemPlace,
  since: CopyState,
  files: readonly string[],
): Promise<OwnChange[]> {
  const found = new Map<string, OwnChange>();
  for (const commit of new Set(files.map((path) => levelAt(since, path)))) {
    const level = files.filter((path) => levelAt(since, path) === commit);
    for (const change of await changesSince(place, commit, level)) {
      const known = found.get(change.commit);
      if (known) known.files.push(...change.files);
      else found.set(change.commit, change);
    }
  }
  return [...found.values()].sort((a, b) => b.at - a.at);
}

async function changesSince(
  place: ItemPlace,
  since: string,
  files: readonly string[],
): Promise<OwnChange[]> {
  const { workspaceDir, path } = place;
  const said = await git(
    workspaceDir,
    [
      "log",
      "--format=%x01%H%x02%ct%x02%B%x02",
      "--name-only",
      "-z",
      `${since}..HEAD`,
      "--",
      `:(literal)${path}`,
    ],
    { trim: false },
  ).catch(() => "");
  const wanted = new Set(files);
  const changes: OwnChange[] = [];
  for (const entry of said.split("\x01").slice(1)) {
    const [commit = "", seconds = "", message = "", names = ""] = entry.split("\x02");
    const touched = names
      .split("\0")
      .map((name) => name.replace(/^\n+/, "").slice(path.length + 1))
      .filter((name) => wanted.has(name));
    if (touched.length === 0) continue;
    const taskId = place.kind === "panel" ? await stampAt(place, commit) : undefined;
    changes.push({
      commit,
      words: reportWords(message),
      at: Number(seconds) * 1000,
      files: touched,
      ...(taskId ? { taskId } : {}),
    });
  }
  return changes;
}

/** A turn's commit holds its report whole in the body when the subject was cut (`splitMessage`). */
export function reportWords(message: string): string {
  const [subject = "", ...rest] = message.trim().split("\n");
  const body = rest.join("\n").trim();
  const report = subject.endsWith("...") && body ? body : message.trim();
  return cutText(reportSummary(report) || report, CHANGE_WORDS_MAX);
}

async function stampAt(
  { workspaceDir, path }: ItemPlace,
  commit: string,
): Promise<string | undefined> {
  try {
    const text = await git(workspaceDir, ["cat-file", "blob", `${commit}:${path}/manifest.json`]);
    const taskId = (JSON.parse(text) as { origin?: { taskId?: unknown } } | null)?.origin?.taskId;
    return typeof taskId === "string" ? taskId : undefined;
  } catch {
    return undefined;
  }
}

/** Names a state in a few characters, so a press answers the very state its line showed. */
export function stateName(files: CopyFiles): string {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 32);
}
