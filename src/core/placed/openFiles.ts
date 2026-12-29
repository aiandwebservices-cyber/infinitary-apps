import { constants } from "node:fs";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { hostEnv } from "../hostEnv";
import { programEnd, programFailure } from "../programThread";
import { execFailure } from "./execFailure";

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

/**
 * The files and disks a program on Linux has open for writing. One with no
 * name left, such as the shared memory of a virtual machine, is left out: it
 * is no file anyone keeps.
 */
export async function procWrittenFiles(pid: number): Promise<string[]> {
  const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
  const written = await Promise.all(
    fds.map(async (fd) => {
      try {
        const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8");
        const flags = Number.parseInt(/^flags:\s*([0-7]+)/m.exec(info)?.[1] ?? "0", 8);
        if ((flags & (constants.O_WRONLY | constants.O_RDWR)) === 0) return "";
        const file = await readlink(`/proc/${pid}/fd/${fd}`);
        if (!file.startsWith("/") || file.startsWith("/memfd:") || file.endsWith(" (deleted)"))
          return "";
        const kind = await stat(`/proc/${pid}/fd/${fd}`);
        return kind.isFile() || kind.isBlockDevice() ? file : "";
      } catch {
        return "";
      }
    }),
  );
  return written.filter((file) => file !== "");
}

/**
 * Like `procWrittenFiles`, but returns null if `/proc/<pid>/fd` or any still-open
 * descriptor cannot be inspected, so an incomplete reading never misclassifies a
 * shared runtime as the task's own.
 */
export async function procWrittenFilesComplete(pid: number): Promise<string[] | null> {
  let fds: string[];
  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch {
    return null;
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
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
  }
  return written;
}

/** Process numbers to base names from Mac `ps -ww -p ... -o pid=,comm=`. */
export function parseMacProcessNames(text: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const raw = match[2];
    if (!raw) continue;
    const slash = raw.lastIndexOf("/");
    const name = slash >= 0 ? raw.slice(slash + 1) : raw;
    if (pid > 0 && name) names.set(pid, name);
  }
  return names;
}

/** Base names of specific living programs on a Mac, or null if `ps` failed or timed out. */
export async function macProcessNames(
  pids: readonly number[],
  timeoutMs: number,
): Promise<Map<number, string> | null> {
  if (!pids.length) return new Map();
  const end = await programEnd(
    {
      file: "/bin/ps",
      args: ["-ww", "-p", pids.join(","), "-o", "pid=,comm="],
      env: hostEnv({ LC_ALL: "C" }),
      maxBuffer: 1024 * 1024,
    },
    timeoutMs,
  );
  // ps exits 1 when none of the named processes still exist; stdout is then empty.
  if (end && !end.over && (end.code === 0 || end.code === 1))
    return parseMacProcessNames(end.stdout);
  return null;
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
