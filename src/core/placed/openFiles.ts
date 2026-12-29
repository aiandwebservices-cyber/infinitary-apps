import { constants } from "node:fs";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { hostEnv } from "../hostEnv";
import { programEnd, programFailure } from "../programThread";
import { execFailure } from "./execFailure";
import type { ProcessReading } from "./processResources";

/**
 * What programs hold open, as the system lists it: lsof on a Mac, /proc on
 * Linux. The reading of the programs holding a closed task's folders
 * (`folderHolders`) and of who asked over a loopback connection
 * (`loopbackCaller`) both read here.
 */

/**
 * What lsof lists for `select`, in numbers rather than names, or null when
 * it could not list. lsof exits 1 when some listing failed, with what it
 * could read on stdout, which is kept; a reading stopped at its time limit
 * is cut short, so it is null. `failed` hears why a null came back.
 */
export async function readLsof(
  select: readonly string[],
  options: {
    timeoutMs: number;
    maxBuffer?: number;
    requireComplete?: boolean;
    failed?: (why: string) => void;
  },
): Promise<string | null> {
  const began = performance.now();
  // `-b` keeps lsof off the kernel calls that can block on a stuck mount,
  // which once held a whole reading past its time limit.
  const end = await programEnd(
    {
      file: "/usr/sbin/lsof",
      args: ["-b", "-n", "-P", "-w", ...select],
      env: hostEnv({ LC_ALL: "C" }),
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
    },
    options.timeoutMs,
  );
  if (end && !end.over) {
    if (end.code === 0) return end.stdout;
    if (!options.requireComplete && end.code === 1 && end.stdout) return end.stdout;
  }
  const why = programFailure("lsof", end);
  options.failed?.(execFailure(why, options.timeoutMs, performance.now() - began));
  return null;
}

export async function procPids(): Promise<number[] | null> {
  try {
    return (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry)).map(Number);
  } catch {
    return null;
  }
}

export async function procOpenFiles(pid: number): Promise<string[]> {
  const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
  const targets = await Promise.all(
    fds.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")),
  );
  return targets.filter((target) => target !== "");
}

async function readProcWrittenFiles(pid: number, strict: boolean): Promise<string[] | null> {
  let fds: string[];
  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch {
    return strict ? null : [];
  }
  const written: string[] = [];
  for (const fd of fds) {
    try {
      const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8");
      const flags = Number.parseInt(/^flags:\s*([0-7]+)/m.exec(info)?.[1] ?? "0", 8);
      if ((flags & (constants.O_WRONLY | constants.O_RDWR)) === 0) continue;
      const file = await readlink(`/proc/${pid}/fd/${fd}`);
      if (!file.startsWith("/") || file.startsWith("/memfd:") || file.endsWith(" (deleted)"))
        continue;
      const kind = await stat(`/proc/${pid}/fd/${fd}`);
      if (kind.isFile() || kind.isBlockDevice()) written.push(file);
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return written;
}

/**
 * The files and disks a program on Linux has open for writing. One with no
 * name left, such as the shared memory of a virtual machine, is left out: it
 * is no file anyone keeps.
 */
export async function procWrittenFiles(pid: number): Promise<string[]> {
  return (await readProcWrittenFiles(pid, false)) ?? [];
}

/**
 * Like `procWrittenFiles`, but returns null if `/proc/<pid>/fd` or any still-open
 * descriptor cannot be inspected, so an incomplete reading never misclassifies a
 * shared runtime as the task's own.
 */
export async function procWrittenFilesComplete(pid: number): Promise<string[] | null> {
  return readProcWrittenFiles(pid, true);
}

/**
 * One consistent Mac process snapshot from `ps -ww -axo pid=,ppid=,pgid=,stat=,lstart=,comm=`,
 * pairing each program's group, parent, birth stamp, exit state, and base name from the same read.
 * Returns null if the listing is empty or malformed.
 */
export function parseMacCancelPass(
  text: string,
): { rows: ProcessReading[]; names: Map<number, string> } | null {
  const rows: ProcessReading[] = [];
  const names = new Map<number, string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})(?:\s+(.*?))?\s*$/.exec(
        line,
      );
    if (!match) return null;
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    const group = Number(match[3]);
    const stat = match[4] ?? "";
    const started = match[5] ?? "";
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(parent) ||
      parent < 0 ||
      !Number.isSafeInteger(group) ||
      group < 0 ||
      !started
    )
      return null;
    const bornMs = Date.parse(started);
    rows.push({
      pid,
      parent,
      group,
      started,
      residentBytes: 0,
      ...(Number.isFinite(bornMs) ? { bornMs } : {}),
      ...(stat.includes("Z") || stat.includes("X") ? { exited: true } : {}),
      ...(stat.includes("T") || stat.includes("t") ? { stopped: true } : {}),
    });
    const raw = match[6]?.trim() ?? "";
    if (raw) {
      const slash = raw.lastIndexOf("/");
      const name = slash >= 0 ? raw.slice(slash + 1) : raw;
      if (name) names.set(pid, name);
    }
  }
  return rows.length ? { rows, names } : null;
}

/**
 * One consistent Mac process snapshot (groups, births, and base names read together in one `ps`
 * call), or `{ rows: null }` if `ps` failed, timed out, or returned an unreadable table.
 */
export async function macCancelPass(
  timeoutMs: number,
): Promise<{ rows: ProcessReading[] | null; names?: Map<number, string> }> {
  const end = await programEnd(
    {
      file: "/bin/ps",
      args: ["-ww", "-axo", "pid=,ppid=,pgid=,stat=,lstart=,comm="],
      env: hostEnv({ LC_ALL: "C" }),
      maxBuffer: 16 * 1024 * 1024,
    },
    timeoutMs,
  );
  if (end && !end.over && end.code === 0) {
    const parsed = parseMacCancelPass(end.stdout);
    if (parsed) return parsed;
  }
  return { rows: null };
}

/** Files and block devices `targetPid` has open for writing in `lsof -F pfatn` output. */
export function writtenFilesFromLsof(text: string, targetPid: number): string[] {
  const written: string[] = [];
  let pid = 0;
  let access = "";
  let type = "";
  for (const line of text.split("\n")) {
    const field = line[0];
    const value = line.slice(1);
    if (field === "p") pid = Number(value);
    else if (field === "f") {
      access = "";
      type = "";
    } else if (field === "a") access = value;
    else if (field === "t") type = value;
    else if (
      field === "n" &&
      pid === targetPid &&
      (access === "w" || access === "u") &&
      (type === "REG" || type === "BLK")
    )
      written.push(value);
  }
  return written;
}

/** Files and disks a single program on a Mac has open for writing, or null if lsof failed or was partial. */
export async function macWrittenFiles(pid: number, timeoutMs: number): Promise<string[] | null> {
  const listed = await readLsof(["-p", String(pid), "-F", "pfatn"], {
    timeoutMs,
    requireComplete: true,
  });
  return listed === null ? null : writtenFilesFromLsof(listed, pid);
}
