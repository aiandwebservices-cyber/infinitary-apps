import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import {
  RUNBOOK_RULES_FOLDER,
  type RunbookRule,
  readRunbookRules,
} from "../../shared/runbookRules";
import {
  crewSectionsOf,
  type RunbookManifest,
  type RunbookSkillFiles,
  runbookManifestSchema,
} from "../../shared/runbooks";
import { findUnknownAppToolPlaceholders, renderAppToolMentions } from "../axi/appToolWords";
import { readCardSections } from "./cardSections";
import { readReaderOffers } from "./readerOffers";
import {
  GUIDANCE_FILES,
  RUNBOOK_RULES_REFUSAL,
  RunbookFileError,
  runbookPath,
} from "./runbookFiles";

/**
 * Asynchronous runbook validation and skill file reading (`node:fs/promises`),
 * so opening a crewmate with hundreds of runbook skill files yields cleanly to
 * the event loop instead of blocking the main thread synchronously.
 */

export type CachedSkillEntry = {
  name: string;
  skill: RunbookSkillFiles;
  /** Pre-serialized JSON of `skill`, matching `JSON.stringify(skill)` for exact SHA reuse. */
  json: string;
};

async function readJsonAsync(root: string, file: string): Promise<unknown> {
  const text = await readFile(join(root, file), "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw Object.assign(error as SyntaxError, { file });
  }
}

async function runbookRulesOfAsync(root: string, zone: string): Promise<RunbookRule[]> {
  const folder = join(root, RUNBOOK_RULES_FOLDER);
  let entries: Dirent[];
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile())
      // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
      throw new Error(`${RUNBOOK_RULES_FOLDER}/${entry.name} is not a rule's .json or .md file.`);
    files.set(entry.name, await readFile(join(folder, entry.name), "utf8"));
  }
  const read = readRunbookRules(files, zone);
  if ("error" in read) throw new Error(read.error);
  return read.rules;
}

/**
 * Asynchronous counterpart to `checkRunbookFiles` (`./runbookFiles.ts`),
 * enforcing the exact same plain-file, symlink, extension, placeholder and
 * rules boundaries while yielding between file reads.
 */
export async function checkRunbookFilesAsync(
  root: string,
  identity?: { author: string; version: string },
  options: { rulesZone?: string } = {},
): Promise<RunbookManifest & { author: string; version: string; rules?: RunbookRule[] }> {
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new RunbookFileError(
      "A runbook must be a plain folder.",
      ".",
      "Put its files in a plain folder.",
    );
  const manifestStat = await lstat(join(root, "runbook.json"));
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink())
    throw new RunbookFileError(
      "A runbook manifest must be a plain file.",
      "runbook.json",
      "Put a plain runbook.json there.",
    );
  const manifest = runbookManifestSchema.parse({
    ...((await readJsonAsync(root, "runbook.json")) as object),
    ...identity,
  });
  if (!manifest.author || !manifest.version)
    throw new RunbookFileError(
      "An added runbook must name its author and version.",
      "runbook.json",
      'Give it "author" and "version".',
    );
  const panels = (manifest.panels ?? []).map((file) => runbookPath(root, file));
  for (const panel of panels) {
    if (!(await lstat(panel)).isDirectory())
      throw new RunbookFileError(
        "A runbook's panel must be a folder.",
        relative(root, panel),
        "Name the folder that holds the panel's panel.tsx.",
      );
  }
  const inPanel = (path: string) =>
    panels.some((panel) => path === panel || path.startsWith(`${panel}${sep}`));
  let holdsRules = false;
  const walk = async (dir: string): Promise<void> => {
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      const name = dirent.name;
      const path = join(dir, name);
      const kind =
        dirent.isSymbolicLink() || dirent.isDirectory() || dirent.isFile()
          ? dirent
          : await lstat(path);
      if (kind.isSymbolicLink())
        throw new RunbookFileError(
          "A runbook cannot hold symbolic links.",
          relative(root, path),
          "Put the file itself there instead of a link.",
        );
      if (dir === root && name === RUNBOOK_RULES_FOLDER) holdsRules = true;
      if (kind.isDirectory()) await walk(path);
      else if (
        !kind.isFile() ||
        (!inPanel(path) && !GUIDANCE_FILES.has(extname(name).toLowerCase()))
      )
        throw new RunbookFileError(
          `A runbook holds guidance, HTML parts and pictures only; ${relative(root, path)} is not one of those files.`,
          relative(root, path),
          `Take it out, or give it one of these endings: ${[...GUIDANCE_FILES].join(", ")}.`,
        );
    }
  };
  await walk(root);
  const reference = (file: string): string => {
    const path = runbookPath(root, file);
    if (inPanel(path) || panels.some((panel) => panel.startsWith(`${path}${sep}`)))
      throw new RunbookFileError(
        "Runbook guidance and skills cannot include a panel's source folder.",
        "runbook.json",
        `Keep "${file}" out of the panel's folder.`,
      );
    return path;
  };
  for (const file of [manifest.skills, manifest.parts]) {
    if (file && !(await lstat(reference(file))).isDirectory())
      throw new RunbookFileError(
        "Runbook skills and parts must be folders.",
        file,
        "Name a folder there in runbook.json.",
      );
  }
  const checkPlaceholders = (text: string, path: string) => {
    const unknown = findUnknownAppToolPlaceholders(text);
    if (unknown.length > 0)
      throw new RunbookFileError(
        `Unknown tool placeholder {{tool:${unknown[0]}}} in ${relative(root, path)}.`,
        relative(root, path),
        "Name a tool the app has, or write the words without the placeholder.",
      );
  };
  if (manifest.skills) {
    const walkSkills = async (dir: string): Promise<void> => {
      for (const dirent of await readdir(dir, { withFileTypes: true })) {
        const name = dirent.name;
        const path = join(dir, name);
        const kind =
          dirent.isSymbolicLink() || dirent.isDirectory() || dirent.isFile()
            ? dirent
            : await lstat(path);
        if (kind.isDirectory()) await walkSkills(path);
        else if (kind.isFile() && extname(name).toLowerCase() === ".md")
          checkPlaceholders(await readFile(path, "utf8"), path);
      }
    };
    await walkSkills(reference(manifest.skills));
  }
  const crewFiles = new Set(crewSectionsOf(manifest).map((section) => section.file));
  for (const file of [
    manifest.firstmate,
    ...crewSectionsOf(manifest).map((section) => section.file),
  ]) {
    if (!file) continue;
    const path = reference(file);
    if (!(await lstat(path)).isFile())
      throw new RunbookFileError(
        "A runbook section must be a text file.",
        file,
        "Name a text file there in runbook.json.",
      );
    if (![".md", ".txt", ".json"].includes(extname(path)))
      throw new RunbookFileError(
        "A runbook section must be plain text.",
        file,
        "Use a .md, .txt or .json file.",
      );
    const body = path.endsWith(".json")
      ? await readJsonAsync(root, file)
      : await readFile(path, "utf8");
    if (path.endsWith(".json") && typeof body !== "string")
      throw new RunbookFileError(
        "A runbook section must be text.",
        file,
        "Make the JSON file hold one string.",
      );
    if (crewFiles.has(file) && typeof body === "string") checkPlaceholders(body, path);
  }
  readCardSections(root, manifest);
  readReaderOffers(root, manifest);
  if (options.rulesZone !== undefined)
    return {
      ...manifest,
      author: manifest.author,
      version: manifest.version,
      rules: await runbookRulesOfAsync(root, options.rulesZone),
    };
  if (holdsRules)
    throw new RunbookFileError(
      RUNBOOK_RULES_REFUSAL,
      RUNBOOK_RULES_FOLDER,
      `Take the ${RUNBOOK_RULES_FOLDER} folder out.`,
    );
  return { ...manifest, author: manifest.author, version: manifest.version };
}

async function textFilesAsync(root: string, prefix = ""): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const entries = (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const dirent of entries) {
    const name = dirent.name;
    const file = join(prefix, name);
    const full = join(root, file);
    const kind =
      dirent.isSymbolicLink() || dirent.isDirectory() || dirent.isFile()
        ? dirent
        : await lstat(full);
    if (kind.isSymbolicLink()) throw new Error("A runbook cannot link outside its folder.");
    if (kind.isDirectory()) Object.assign(files, await textFilesAsync(root, file));
    else if (kind.isFile()) {
      if (extname(name).toLowerCase() === ".md") {
        const rendered = renderAppToolMentions(await readFile(full, "utf8"));
        files[file] = Buffer.from(rendered, "utf8").toString("base64");
      } else {
        files[file] = (await readFile(full)).toString("base64");
      }
    }
  }
  return files;
}

/**
 * Reads every skill folder directly beneath `root` asynchronously, returning
 * sorted entries with pre-serialized JSON for caching across crew opens.
 */
export async function readSkillRootAsync(root: string): Promise<CachedSkillEntry[]> {
  let names: string[];
  try {
    names = (await readdir(root)).sort();
  } catch {
    return [];
  }
  const result: CachedSkillEntry[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const dir = join(root, name);
    try {
      if (!(await stat(join(dir, "SKILL.md"))).isFile()) continue;
    } catch {
      continue;
    }
    const files = await textFilesAsync(dir);
    const skill: RunbookSkillFiles = { name, files };
    result.push({ name, skill, json: JSON.stringify(skill) });
  }
  return result;
}
