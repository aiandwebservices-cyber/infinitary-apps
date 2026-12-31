import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, posix, resolve, sep, win32 } from "node:path";
import { HOOK_FILE_MAX_BYTES, type HookFile, type HookPart } from "@shared/hooks";
import { hostPlatform } from "../platform";
import { digestFile, needsItsFolder } from "../programFile";

/**
 * The files a hook's command line names, and the line with each replaced by
 * a placeholder for its kept copy (docs/hooks.md, "Kept copies"): only a
 * copy of what the person approved runs, never the file as it is later. A
 * native program is the exception: it loads the libraries beside it, so it
 * runs where it is installed, while its bytes are the approved ones.
 *
 * A file counts when a word of the line, quotes taken off, resolves to a
 * regular file under the home folder or the project's folder: an absolute
 * path, one under `~`, `$HOME` or `$CLAUDE_PROJECT_DIR` (in Claude Code's
 * documented form `"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh` too), or a
 * relative path, which Claude Code runs from the project's folder. A word
 * that names a file from the project's folder and is not kept so marks the
 * hook `unkept`, since it would run what the crewmate's working copy holds:
 * one under `$CLAUDE_PROJECT_DIR`, `./` or `../` anywhere in the line, or a
 * relative path where the line names a program to run or the script a shell
 * or interpreter runs (`.claude/hooks/guard.sh`, `bash scripts/check.sh`),
 * in a user hook or missing from the project's folder. A name with no folder
 * counts only as that script (`python3 guard.py`): anywhere else it may be
 * any word. Other relative arguments, such as `eslint src/`, are what a
 * program reads, which is not pinned. Once the line has left the top of the
 * working copy, as after `cd packages/a`, a relative path is never looked up
 * in the project's folder, where another file may have its name.
 */

export type HookPlaces = {
  home: string;
  /** The project's own folder, for a project's hook; never a task's working copy. */
  project?: string;
};

/** A run of characters a shell reads as one word's text, quotes and expansions of the two folders included. */
const WORD = /(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>()`'"])+/g;

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** A word's text with its quotes taken off. */
function unquoted(word: string): string {
  let text = "";
  for (const piece of word.match(/"[^"]*"|'[^']*'|[^'"]+/g) ?? []) {
    if (piece.startsWith("'")) text += piece.slice(1, -1);
    else text += piece.startsWith('"') ? piece.slice(1, -1) : piece;
  }
  return text;
}

/**
 * A word that names a file from the project's folder, which a crewmate's
 * hook would read from its working copy, where the crewmate writes, unless
 * a kept copy runs in its place.
 */
function fromProject(word: string, runs: boolean, platform = hostPlatform()): boolean {
  if (platform === "win32") return fromProjectOnWindows(inShWords(unquoted(word), platform), runs);
  const text = unquoted(word);
  if (/^(?:\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b|\.\.?\/)/.test(text)) return true;
  return runs && text.includes("/") && !isAbsolute(text) && !/^(?:~|\$)/.test(text);
}

/**
 * `fromProject` for a line cmd.exe runs, whose paths take either slash and
 * may start at a drive's own folder (`C:guard.cmd`). cmd.exe expands
 * neither `~` nor `$NAME`, and leaves `%NAME%` as it is while this computer
 * has no such variable, so a path under one of those that has no kept copy
 * is read from the working copy, as any other relative path is. A path under
 * a variable it has, such as `%USERPROFILE%\guard.cmd`, leads where that
 * variable says.
 */
function fromProjectOnWindows(text: string, runs: boolean): boolean {
  if (/^(?:\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b|\.\.?[\\/])/.test(text)) return true;
  if (!runs || win32.isAbsolute(text)) return false;
  const variable = /^%([^%:]+)(?::[^%]*)?%/.exec(text)?.[1];
  const known = variable !== undefined && process.env[variable] !== undefined;
  return text.includes("/") || (!known && /\\|^[A-Za-z]:/.test(text));
}

/** A word's text with the home and project folders named as sh names them, where cmd.exe has names of its own. */
function inShWords(text: string, platform = hostPlatform()): string {
  if (platform !== "win32") return text;
  return text
    .replace(/^~\\/, "~/")
    .replace(/%(?:CLAUDE_PROJECT_DIR|CD)%(?=[\\/])/gi, () => "$CLAUDE_PROJECT_DIR");
}

/**
 * Programs whose first argument that is not an option is the script they
 * run, each with its options after which it runs code given inline or a
 * module instead.
 */
const RUNS_SCRIPT = new Map<string, readonly string[]>([
  ...["sh", "bash", "zsh", "dash"].map((shell): [string, string[]] => [shell, ["-c"]]),
  ["node", ["-e", "-p", "--eval", "--print"]],
  ["bun", ["-e", "-p", "--eval", "--print"]],
  ["python", ["-c", "-m"]],
  ["python3", ["-c", "-m"]],
  ["ruby", ["-e"]],
  ["perl", ["-e", "-E"]],
]);

/** A program's entry in `RUNS_SCRIPT`: looked up by its file name, a Windows path's and `.exe` included. */
const programName = (program: string) => win32.basename(program).replace(/\.exe$/i, "");

/** The entry of an interpreter under its other names: a version's (`python3.12`), Debian's `nodejs` and Windows' `py`. */
function otherName(name: string): string {
  if (name === "nodejs") return "node";
  return name === "py" ? "python" : name.replace(/[\d.]+$/, "");
}

/** What may stand before a command's program: a variable it sets, a shell's own word, or a program that starts it. */
const BEFORE_PROGRAM =
  /^(?:[A-Za-z_]\w*=.*|!|\{|if|then|elif|else|while|until|do|exec|command|(?:.*\/)?(?:env|nohup|nice|time))$/s;

/**
 * The options, of `RUNS_SCRIPT`'s programs and of those that start one,
 * whose value is the next word, so that value is neither the script nor the
 * program. The value of one missing here is read as the script, which lists
 * the hook as Not run unless the project's folder holds a file by that name:
 * then that file is kept and the script is missed. After a program that
 * starts another the value is read as the program, and the script is missed.
 */
const OPTION_VALUE = new Map<string, RegExp>([
  ...["sh", "bash", "zsh", "dash"].map((shell): [string, RegExp] => [
    shell,
    /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/,
  ]),
  [
    "node",
    /^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--env-file|--env-file-if-exists|--input-type|--run|--title|--watch-path)$/,
  ],
  ["bun", /^(?:-r|--preload|--env-file|-c|--config)$/],
  ["python", /^(?:-[A-Za-z]*[WX]|--check-hash-based-pycs)$/],
  ["python3", /^(?:-[A-Za-z]*[WX]|--check-hash-based-pycs)$/],
  ["ruby", /^-[rIE]$/],
  ["perl", /^-I$/],
  ["env", /^(?:-[A-Za-z0]*[uP]|--unset)$/],
  ["nice", /^(?:-n|--adjustment)$/],
  ["exec", /^-[cl]*a$/],
  ["time", /^(?:-[A-Za-z]*[fo]|--format|--output)$/],
]);

/**
 * A cluster of short options up to the first that takes the rest of the word
 * as its value, as `set` is in `-rset`, or as its code or module, as in
 * `-mjson.tool`.
 */
const VALUE_WITHIN = new Map<string, RegExp>([
  ["bun", /^-[A-Za-z]*?([cepr])/],
  ["python", /^-[A-Za-z]*?([cmWX])/],
  ["python3", /^-[A-Za-z]*?([cmWX])/],
  ["ruby", /^-[A-Za-z0-9]*?([erICEKFi])/],
  ["perl", /^-[A-Za-z0-9]*?([eEMmIFi])/],
]);

/** The options that run a program in another folder, which follows in the same word or the next. */
const OPTION_FOLDER = new Map<string, RegExp>([
  ["bun", /^--cwd(?:=|$)(.*)$/s],
  ["ruby", /^-[CX](.*)$/s],
  ["env", /^(?:-C|--chdir(?:=|$))(.*)$/s],
]);

/** An option that has `name` read its program from standard input, so a word after it is that program's argument. */
const readsInput = (name: string, option: string) =>
  /^(?:sh|bash|zsh|dash)$/.test(name) ? /^-[A-Za-z]*s[A-Za-z]*$/.test(option) : option === "-";

/**
 * Whether `option` is one of `options`, alone or within a cluster of short
 * options such as `-lc` or `-ne`, where the code still follows.
 */
function inlineCode(option: string, options: readonly string[]): boolean {
  if (options.includes(option)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(option)) return false;
  return options.some((one) => /^-[A-Za-z]$/.test(one) && option.includes(one[1] ?? ""));
}

/** The folder the line is in: a path from the top of the working copy, `~` outside it, undefined when it cannot be told. */
type Folder = string | undefined;
const TOP = ".";
const OUTSIDE = "~";

/** The folder that `cd` or a folder option naming `to` leads to. */
function folderAfter(from: Folder, to: string): Folder {
  if (/^(?:\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\}|%CLAUDE_PROJECT_DIR%)$/i.test(to))
    return TOP;
  if (isAbsolute(to) || /^(?:~|\$HOME\b|\$\{HOME\}|%USERPROFILE%)/i.test(to)) return OUTSIDE;
  if (from === undefined || to === "" || to === "-" || /[$%]/.test(to)) return undefined;
  if (from === OUTSIDE) return OUTSIDE;
  return posix.join(from, to.replace(/\\/g, "/")).replace(/(?<=.)\/$/, "");
}

/** The line with each break after a backslash as spaces, as a shell joins them, every index kept. */
const joinedLines = (command: string) =>
  command.replace(/\\\r?\n/g, (joint) => " ".repeat(joint.length));

type LineWord = {
  word: string;
  index: number;
  /** A program, or a word where a shell or interpreter takes its script: what an organization's hook must name in full. */
  runs: boolean;
  /** Certainly a file the line runs from the working copy, so one with no folder in its name is a file too. */
  script: boolean;
  /** The line is at the top of the working copy here, so a relative path is the project folder's. */
  top: boolean;
};

/**
 * Each word of a command line with whether the line runs it: a program, at
 * the line's start and after each `;`, `&`, `|`, `(` or line break, never
 * after a redirection such as `&>` or `2>&1`, or the script a shell or
 * interpreter it names runs, as an argument or from `<`. Code given inline,
 * as `bash -c` or `node -e` takes it, is the command's own text, kept whole.
 *
 * `runs` is what an organization's hook is read by. It knows only a program
 * at a command's start and the first word after an interpreter that is not
 * an option: reading more would stop every call of a hook that runs now.
 *
 * `script` follows the line as a shell does: past what stands before a
 * program with its options, past redirections, and into the folder a `cd`
 * leads to. Text over several lines, in quotes or after `<<`, and a comment
 * are never commands. Since `bun lint` runs a package's script by its name,
 * a name counts after `bun` only with an ending.
 */
function* lineWords(command: string): Generator<LineWord> {
  let end = 0;
  let scripts: readonly string[] | undefined;
  /** The quote, `#` or `<<` whose text the words are in, and the word that ends a `<<`. */
  let aside = "";
  let heredoc = "";
  let starts = true;
  /** The word before the program whose options are read. */
  let before = "";
  let name = "";
  let inline: readonly string[] | undefined;
  let value: "" | "skip" | "folder" = "";
  let input = false;
  let folder: Folder = TOP;
  /** The folder an option gives this one command. */
  let own: { folder: Folder } | undefined;
  let moves = false;
  /** What each open parenthesis or backquote returns the line to. */
  const outer: { by: string; folder: Folder; starts: boolean; before: string }[] = [];
  const pushed: Folder[] = [];

  for (const match of command.matchAll(WORD)) {
    const word = match[0];
    const text = unquoted(word);
    const index = match.index ?? 0;
    const between = command.slice(end, index);
    const gap = between.replace(/&>>?|>>?&|<&/g, "");
    const program = end === 0 ? /^\s*$/.test(gap) : /[;&|(\n]/.test(gap);
    const runs = program || (scripts !== undefined && !word.startsWith("-"));
    if (program) scripts = RUNS_SCRIPT.get(programName(text));
    else if (runs || (scripts && inlineCode(text, scripts))) scripts = undefined;
    end = index + word.length;

    let shell = "";
    /** The word goes on from a substitution, as `/lib` does in `$(pwd)/lib`. */
    let joined = false;
    for (const [at, ch] of [...between].entries()) {
      if (ch === "\n" && aside === "#") aside = "";
      if (ch === "\n" && aside === "" && heredoc) aside = "<<";
      if (ch === aside) aside = "";
      // A quote WORD left alone has its pair on a later line.
      else if (/['"]/.test(ch) && !aside && command.includes("\n", index - between.length + at))
        aside = ch;
      else if (!aside) {
        shell += ch;
        if (moves && /[;&|\n()`]/.test(ch)) {
          folder = /[(`]/.test(ch) ? undefined : OUTSIDE;
          moves = false;
        }
        const closes = ch === ")" || (ch === "`" && outer.at(-1)?.by === ch);
        joined = closes && outer.length > 0;
        if (closes || ch === "(" || ch === "`") {
          if (!closes) outer.push({ by: ch, folder, starts, before });
          // A `)` that closes nothing ends a `case` pattern, and a command follows it.
          const to = (closes && outer.pop()) || { folder, starts: true, before: "" };
          ({ folder, starts, before } = to);
          value = "";
          inline = own = undefined;
        }
      }
    }
    const inText = aside !== "";
    if (aside === "<<" && text === heredoc && between.includes("\n")) aside = heredoc = "";
    if (!inText && word.startsWith("#")) aside = "#";

    let script = false;
    if (!inText && !aside && !joined) {
      if (/[;&|(\n]/.test(shell.replace(/&>>?|>>?&|<&|>\|/g, ""))) {
        starts = true;
        before = value = "";
        inline = own = undefined;
      }
      const redirect = /[<>]+[&|]?(?=\s*$)/.exec(shell)?.[0];
      const shells = /^(?:sh|bash|zsh|dash)$/.test(name);
      if (redirect !== undefined || (/^\d+$/.test(word) && /[<>]/.test(command[end] ?? ""))) {
        if (redirect === "<<") heredoc = text.replace(/^-/, "");
        script = redirect === "<" && inline !== undefined;
      } else if (value) {
        if (value === "folder") own = { folder: folderAfter(own ? own.folder : folder, text) };
        value = "";
      } else if (starts && !(before && text.startsWith("-"))) {
        const called = programName(text);
        // `env` takes any name before `=`, and `$(cat .env)` and `$VARS` hold settings for it.
        const setting = before === "env" && /^\$|=/.test(text);
        starts = setting || BEFORE_PROGRAM.test(text);
        if (starts) before = setting ? before : called;
        else {
          name = RUNS_SCRIPT.has(called) ? called : otherName(called);
          inline = RUNS_SCRIPT.get(name);
          input = false;
          script = text.includes("/");
          moves = /^(?:cd|chdir|pushd)$/i.test(text);
          if (/^pushd$/i.test(text)) pushed.push(folder);
          if (/^popd$/i.test(text) && pushed.length > 0) folder = pushed.pop();
        }
      } else if (moves) {
        if (!/^(?:-[A-Za-z@]+|--|\/d)$/i.test(text)) {
          folder = folderAfter(folder, text);
          moves = false;
        }
      } else if (
        text.startsWith("-") ||
        (shells && /^\+[A-Za-z]/.test(text)) ||
        (name === "bun" && text === "run")
      ) {
        const whose = starts ? before : name;
        if (starts || inline) {
          const to = OPTION_FOLDER.get(whose)?.exec(text)?.[1];
          if (to) own = { folder: folderAfter(own ? own.folder : folder, to) };
          else if (to === "") value = "folder";
          else if (OPTION_VALUE.get(whose)?.test(text)) value = "skip";
        }
        if (!starts && inline) {
          input ||= readsInput(name, text);
          const takes = VALUE_WITHIN.get(name)?.exec(text)?.[1];
          if (inlineCode(takes ? `-${takes}` : text.replace(/^(--\w+)=.*$/s, "$1"), inline))
            inline = undefined;
        }
      } else if (inline) {
        script = !input && (name !== "bun" || win32.extname(text) !== "");
        inline = undefined;
      }
    }
    const here = own ? own.folder : folder;
    yield { word, index, runs, script: script && here !== OUTSIDE, top: here === TOP };
  }
}

/**
 * A word the line runs from the working copy, unless a kept copy runs in its
 * place. One that starts with a variable is what that variable holds, but
 * for the two that cmd.exe reads as the working copy.
 */
function runsWorkingCopy({ word, runs, script }: LineWord): boolean {
  if (fromProject(word, runs)) return true;
  const text = unquoted(word);
  if (/^%(?!(?:CLAUDE_PROJECT_DIR|CD)%)[^%]+%/i.test(text)) return false;
  return script && text !== "" && !isAbsolute(text) && !/^[~$]/.test(text);
}

/**
 * A word's text with its quotes taken off and the two folders' names
 * expanded; undefined when it expands anything else, is a name with no
 * folder that is not a script the line runs, or is relative where the line
 * has left the top of the working copy.
 */
function wordPath({ word, script, top }: LineWord, places: HookPlaces): string | undefined {
  const text = unquoted(word);
  const project = places.project;
  const expanded = inShWords(text)
    .replace(/^~(?=\/|$)/, places.home)
    .replace(/\$\{HOME\}|\$HOME\b/g, places.home)
    .replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, project ?? "\u0000");
  if (expanded.includes("\u0000") || expanded.includes("$")) return undefined;
  if (!script && !expanded.includes("/") && !expanded.includes(sep)) return undefined;
  if (expanded.startsWith("-")) return undefined;
  if (isAbsolute(expanded)) return resolve(expanded);
  return project && top ? resolve(project, expanded) : undefined;
}

const under = (path: string, folder: string) =>
  path === folder || path.startsWith(`${folder}${sep}`);

/** A file a command names; a program's bytes are not held, since no copy of it is kept. */
export type NamedHookFile = HookFile & { data?: Buffer };

async function readNamed(path: string): Promise<NamedHookFile | "large" | undefined> {
  try {
    const found = await stat(path);
    if (!found.isFile()) return undefined;
    const exec = (found.mode & 0o111) !== 0;
    if (await needsItsFolder(path))
      return { path, sha256: await digestFile(path), size: found.size, exec, program: true };
    if (found.size > HOOK_FILE_MAX_BYTES) return "large";
    const data = await readFile(path);
    return { path, sha256: sha256(data), size: data.length, exec, data };
  } catch {
    return undefined;
  }
}

/** The files a command names and its parts, each file read now. */
export async function hookCommandFiles(
  command: string,
  places: HookPlaces,
): Promise<{
  files: NamedHookFile[];
  parts: HookPart[];
  large: boolean;
  /** A word names a file from the project's folder that has no kept copy, so it would run from the working copy. */
  unkept: boolean;
}> {
  const files: NamedHookFile[] = [];
  const parts: HookPart[] = [];
  let large = false;
  let unkept = false;
  let at = 0;
  for (const each of lineWords(joinedLines(command))) {
    const { word, index: start } = each;
    const path = wordPath(each, places);
    const inside =
      path !== undefined &&
      (under(path, places.home) || (places.project !== undefined && under(path, places.project)));
    const read = inside && path ? await readNamed(path) : undefined;
    if (read === "large") large = true;
    if (!path || !read || read === "large") {
      if (runsWorkingCopy(each)) unkept = true;
      continue;
    }
    if (start > at) parts.push(command.slice(at, start));
    let index = files.findIndex((file) => file.path === path);
    if (index < 0) {
      files.push(read);
      index = files.length - 1;
    }
    parts.push({ file: index });
    at = start + word.length;
  }
  if (at < command.length) parts.push(command.slice(at));
  return { files, parts, large, unkept };
}

/**
 * Why an organization's hook command cannot run as written, or undefined
 * when it can (docs/hooks.md, "An organization's hooks"): each program the
 * line runs, and each script a shell or interpreter it names runs, must be
 * an absolute path the administrator installed, and no word may name a
 * file from the project's folder, since the crewmate's working copy would
 * decide what runs.
 */
export function organizationCommandProblem(
  command: string,
): "not-absolute" | "working-copy" | undefined {
  const absolute = (word: string) => {
    const text = unquoted(word);
    return posix.isAbsolute(text) || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(text);
  };
  let any = false;
  for (const { word, runs } of lineWords(command)) {
    any = true;
    if (fromProject(word, runs)) return "working-copy";
    if (runs && !absolute(word)) return "not-absolute";
  }
  return any ? undefined : "not-absolute";
}

/**
 * The first word of a hook's line that cmd.exe would read from the
 * crewmate's working copy, its kept copies set aside. A line has one when it
 * was kept on a Mac or Linux computer, where `\` parts no folders, or by a
 * version that did not read the word as a path.
 */
export function windowsWorkingCopyWord(hook: {
  parts: readonly HookPart[];
  files: readonly { name: string }[];
}): string | undefined {
  const copy = (index: number) => win32.join("C:\\", hook.files[index]?.name ?? "");
  for (const { word, runs } of lineWords(runLine(hook.parts, copy, "win32") ?? ""))
    if (fromProject(word, runs, "win32")) return unquoted(word);
  return undefined;
}

/** A path as one shell word, in single quotes. */
export function shellWord(path: string, platform: NodeJS.Platform = hostPlatform()): string {
  if (platform === "win32") return `"${path.replace(/"/g, '""')}"`;
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command line that runs, each file part naming what runs in its place
 * (`copy` gives a file index's path: its kept copy, or a program's own
 * path), or undefined when a copy is missing.
 */
export function runLine(
  parts: readonly HookPart[],
  copy: (index: number) => string | undefined,
  platform: NodeJS.Platform = hostPlatform(),
): string | undefined {
  let line = "";
  for (const part of parts) {
    if (typeof part === "string") {
      line += part;
      continue;
    }
    const path = copy(part.file);
    if (!path) return undefined;
    line += shellWord(path, platform);
  }
  return line;
}

/** Where a kept copy sits under a folder of copies: its fingerprint, then its own name. */
export function keptCopyPath(root: string, file: { sha256: string; name: string }): string {
  return join(root, file.sha256, file.name);
}

/**
 * What an approved command line still runs from the working copy, each file
 * it keeps a copy of set aside: only one approved while Infinitary did not
 * read that word as the script it runs.
 */
export function unkeptScript(hook: {
  parts: readonly HookPart[];
  files: readonly Pick<HookFile, "path">[];
}): string | undefined {
  const line = runLine(hook.parts, (index) => hook.files[index]?.path);
  for (const each of lineWords(joinedLines(line ?? "")))
    if (runsWorkingCopy(each)) return unquoted(each.word);
  return undefined;
}
