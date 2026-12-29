import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ResourceObservation } from "@shared/resources";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import { readLoadJournal } from "../../../tests/helpers/loadJournal";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { AxiChannel, type TaskShell } from "../axi/channel";
import { hostEnv } from "../hostEnv";
import { forkChildProcess } from "../sql/forkChildProcess";
import { LoadLine } from "./loadLine";
import { readProcesses } from "./processResources";

const exec = promisify(execFile);

vi.setConfig({ testTimeout: 35_000 });

// The ordinary-use Mac reading recorded by SCR-380 (loadLine.integration.test.ts), with its
// processors fully busy: the lone run starts and every later one waits behind it.
const busy: ResourceObservation = {
  epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
  sequence: 1,
  status: "sampled",
  sampleMs: 250,
  cpu: { logicalCpus: 10, idleFraction: 0 },
  memory: {
    totalBytes: 25_165_824 * 1024,
    freeBytes: 356_672 * 1024,
    purgeableBytes: 335_184 * 1024,
    fileBackedBytes: 6_852_624 * 1024,
  },
};
const stillClock = () => 0;
const bin = resolve(__dirname, "../../../resources/axi-bin");
const launcher = join(bin, "infinitary-load-axi");
let entry: string;
const channels: AxiChannel[] = [];
const lines: LoadLine[] = [];
beforeAll(async () => {
  entry = await bundleAxiProcess();
}, 60_000);
afterEach(() => {
  for (const channel of channels.splice(0)) channel.close();
  for (const line of lines.splice(0)) line.dispose();
});

/** A long program that says it is ready and runs until its input ends. */
const LONG =
  "console.log('ready');process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";

function run(
  shell: TaskShell,
  dir: string,
  argv: string[],
): {
  child: ChildProcessWithoutNullStreams;
  output: () => string;
  errors: () => string;
  ended: Promise<number | null>;
} {
  const child = spawn(
    launcher,
    ["run", "--processors", "4", "--memory-mib", "4096", "--", ...argv],
    { cwd: dir, env: hostEnv(shell.env), stdio: ["pipe", "pipe", "pipe"] },
  );
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk.toString();
  });
  return {
    child,
    output: () => output,
    errors: () => errors,
    ended: once(child, "exit").then(([code]) => code as number | null),
  };
}

/** One load command in the task's shell, as a crewmate runs it. */
async function command(
  shell: TaskShell,
  dir: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(launcher, args, {
      cwd: dir,
      env: hostEnv(shell.env),
      encoding: "utf8",
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

/**
 * INF-10198 finding 2, the captain's pick to build it: crewmates stopped their own heavy runs
 * with pkill on command text and ended other tasks' runs. A task cancels only its own run,
 * the bare command lists each run's id, command and folder, and a wrapper ended by an outside
 * signal says so and whether its program had started.
 * Fixture: real native wrappers, task channel, command processes and supervisor, the recorded
 * Mac reading with its processors busy, and a real pkill.
 * Failure: a cancel reaching another task's run, a cancelled or pkilled run ending silently or
 * with the wrong started state, or a listing showing another task's run or no command and folder.
 */
describe("cancelling a task's own heavy run", () => {
  it("stops only the asking task's runs, waiting or running, and lists each with its command and folder", async () => {
    const dir = scratchDir("infinitary-load-cancel-");
    const folder = realpathSync(dir);
    const line = new LoadLine({
      stateFile: join(dir, "load.json"),
      now: stillClock,
      wallClock: stillClock,
    });
    lines.push(line);
    line.observe(busy, null);
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(entry),
      binDir: bin,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
    });
    channels.push(channel);
    const owner = channel.grant("owner", { load: line.forTask("owner") });
    const other = channel.grant("other", { load: line.forTask("other") });
    const running = run(owner, dir, [process.execPath, "-e", LONG, "owner-running-mark"]);
    let waiting: ReturnType<typeof run> | undefined;
    try {
      await expect.poll(running.output).toContain("ready");
      waiting = run(other, dir, [process.execPath, "-e", LONG, "other-waiting-mark"]);
      await expect
        .poll(() => line.snapshot().runs.map((run) => [run.taskId, run.state]))
        .toEqual([
          ["owner", "running"],
          ["other", "waiting"],
        ]);
      const [ownerRun, otherRun] = line.snapshot().runs;
      if (!ownerRun?.id || !otherRun?.id) throw new Error("both runs hold a place");

      const listed = await command(other, dir, []);
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain(
        `commands[1]:\n  - id: ${otherRun.id}\n    state: waiting\n    command: "${process.execPath} -e ${LONG} other-waiting-mark"\n    folder: "${folder}"\n`,
      );
      expect(listed.stdout).not.toContain(ownerRun.id);
      expect(listed.stdout).not.toContain("owner-running-mark");

      const refused = await command(other, dir, ["cancel", ownerRun.id]);
      expect(refused.code).not.toBe(0);
      expect(refused.stdout).toContain(
        `This task has no run ${ownerRun.id} in this computer's line`,
      );
      expect(line.snapshot().runs.map((run) => run.id)).toEqual([ownerRun.id, otherRun.id]);

      const ownerListed = await command(owner, dir, []);
      expect(ownerListed.stdout).toContain(
        `  - id: ${ownerRun.id}\n    state: running\n    command: "${process.execPath} -e ${LONG} owner-running-mark"\n    folder: "${folder}"\n`,
      );

      const stoppedWaiting = await command(other, dir, ["cancel", otherRun.id]);
      expect(stoppedWaiting.code).toBe(0);
      expect(stoppedWaiting.stdout).toContain(
        `cancelled: ${otherRun.id}\nwas: waiting\nsignal: TERM`,
      );
      expect(await waiting.ended).toBe(143);
      expect(waiting.output()).toBe("");
      expect(waiting.errors()).toContain(
        "ended: signal TERM from outside the program ended this run while it waited in line; its program never started\n",
      );

      const stoppedRunning = await command(owner, dir, ["cancel", ownerRun.id]);
      expect(stoppedRunning.code).toBe(0);
      expect(stoppedRunning.stdout).toContain(
        `cancelled: ${ownerRun.id}\nwas: running\nsignal: TERM`,
      );
      expect(await running.ended).toBe(143);
      expect(running.errors()).toContain(
        "ended: signal TERM from outside the program ended this run after its program started\n",
      );
      expect(line.snapshot().runs).toEqual([]);
    } finally {
      running.child.stdin.end();
      waiting?.child.stdin.end();
      channel.close();
      await Promise.all([running.ended, waiting?.ended]);
    }
  });

  it("says a run's program had started when pkill on its command text ends it", async () => {
    const dir = scratchDir("infinitary-load-pkill-");
    const line = new LoadLine({
      stateFile: join(dir, "load.json"),
      now: stillClock,
      wallClock: stillClock,
    });
    lines.push(line);
    line.observe(busy, null);
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(entry),
      binDir: bin,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
    });
    channels.push(channel);
    const mark = `pkill-mark-${process.pid}-${Date.now()}`;
    const victim = run(channel.grant("victim", { load: line.forTask("victim") }), dir, [
      process.execPath,
      "-e",
      LONG,
      mark,
    ]);
    try {
      await expect.poll(victim.output).toContain("ready");
      await exec("pkill", ["-TERM", "-f", mark]);
      expect(await victim.ended).toBe(143);
      expect(victim.errors()).toContain(
        "ended: signal TERM from outside the program ended this run after its program started\n",
      );
    } finally {
      victim.child.stdin.end();
      channel.close();
      await victim.ended;
    }
  });
});

/**
 * #1139: a run's group can be left holding only zombies, exited processes whose parent outside
 * the group never collects them. Signal zero reads such a group as living (a Mac answers EPERM,
 * Linux success) and no signal ends it, so the run kept its place until that parent ended, its
 * wrapper's end line said its processes still ran, and a cancel took a kill signal and refused.
 * A run leaves the line once its group holds exited processes alone, a run whose program ended
 * while one it left still runs says so and how to stop it, and its cancel ends it.
 * Fixture: real native wrappers, task channel, command processes and supervisor; this computer's
 * real process table read every 250 milliseconds; a perl keeper outside the run's group, as the
 * reproduction's was, that moves children into the group and never collects them; the recorded
 * Mac reading with its processors busy.
 * Failure: the run kept after its group holds only zombies, an end line saying processes still
 * run, a listing without the program's end, or a cancel that refuses or takes a kill signal.
 */
describe("a group left holding only exited processes (#1139)", () => {
  const stops: (() => unknown)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
  });

  async function setup() {
    const dir = scratchDir("infinitary-load-zombies-");
    const line = new LoadLine({
      stateFile: join(dir, "load.json"),
      now: stillClock,
      wallClock: stillClock,
    });
    stops.push(() => line.dispose());
    line.observe(busy, null);
    let reading = true;
    const loop = (async () => {
      while (reading) {
        const rows = await readProcesses();
        if (reading) line.observe(busy, rows);
        await new Promise((done) => setTimeout(done, 250));
      }
    })();
    stops.push(() => {
      reading = false;
      return loop;
    });
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(entry),
      binDir: bin,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
    });
    stops.push(() => channel.close());
    const shell = channel.grant("INF-1139", { load: line.forTask("INF-1139") });
    const journal = () => readLoadJournal(dir);
    return { dir, line, shell, journal };
  }

  /**
   * A keeper outside the group that moves `living` sleeping and `exited` ending children into
   * it and never collects them; resolves once the real table lists them all there. The line
   * reads each table this wait reads, so one has measured the running group before its
   * program ends, however slowly a loaded computer lists its processes.
   */
  async function keeper(line: LoadLine, group: number, living: number, exited: number) {
    // A living child ends once the keeper does, so a check that fails before its cancel
    // leaves nothing running.
    const script = `$| = 1; my ($g, $l, $z) = @ARGV; my $k = $$;
for my $i (1 .. $l + $z) {
  my $pid = fork() // die "fork: $!";
  if ($pid == 0) { setpgrp(0, $g) or die "setpgrp: $!"; if ($i <= $l) { sleep 1 while getppid() == $k } exit 0 }
}
print "moved\n"; sleep 600;`;
    const kept = spawn("perl", ["-e", script, String(group), String(living), String(exited)], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const ended = once(kept, "exit");
    // Killing the keeper hands its zombies to the system, which collects them.
    stops.push(() => {
      if (kept.exitCode === null) kept.kill("SIGKILL");
      return ended;
    });
    await expect
      .poll(
        async () => {
          const rows = (await readProcesses()) ?? [];
          if (rows.length) line.observe(busy, rows);
          const members = rows.filter((row) => row.group === group && row.parent === kept.pid);
          return [
            members.filter((row) => !row.exited).length,
            members.filter((row) => row.exited).length,
          ];
        },
        { timeout: 10_000 },
      )
      .toEqual([living, exited]);
  }

  async function started(f: Awaited<ReturnType<typeof setup>>) {
    const program = run(f.shell, f.dir, [process.execPath, "-e", LONG]);
    stops.push(() => {
      program.child.stdin.end();
      return program.ended;
    });
    await expect.poll(program.output).toBe("ready\n");
    const [held] = f.line.forTask("INF-1139").groups();
    if (!held?.id) throw new Error("the run holds a place");
    return { program, id: held.id, group: held.pid };
  }

  it("leaves the line when its program ends and only zombies are left in its group", async () => {
    const f = await setup();
    const { program, group } = await started(f);
    await keeper(f.line, group, 0, 1);
    program.child.stdin.end();
    expect(await program.ended).toBe(0);
    expect(program.errors()).toMatch(/peak memory \d+ MiB measured of 4096 MiB declared \(/);
    expect(program.errors()).not.toContain("still run");
    await expect.poll(() => f.line.snapshot().runs).toEqual([]);
    expect((await f.journal()).filter((each) => each.event === "release")).toHaveLength(1);
  });

  it("names a program's end while a process it left runs, and its cancel ends the run", async () => {
    const f = await setup();
    const { program, id, group } = await started(f);
    await keeper(f.line, group, 1, 1);
    program.child.stdin.end();
    expect(await program.ended).toBe(0);
    expect(program.errors()).toContain(
      `processes its program left still run in its group, so its peak may still rise and the run stays in this computer's line until they end; infinitary-load-axi cancel ${id} stops them`,
    );
    await expect
      .poll(() => f.line.snapshot().runs.map((run) => [run.id, run.processesLeft]))
      .toEqual([[id, 1]]);

    const listed = await command(f.shell, f.dir, []);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("processesLeft");
    expect(listed.stdout).toContain(
      `Run ${id}'s program has ended; 1 process it left still runs in its group`,
    );

    const stopped = await command(f.shell, f.dir, ["cancel", id]);
    expect(stopped.stdout).toContain(`cancelled: ${id}\nwas: running\nsignal: TERM`);
    expect(stopped.code).toBe(0);
    expect(f.line.snapshot().runs).toEqual([]);
  });
});

/**
 * #2982: a cancelled heavy run left commands under `timeout` and a throwaway Postgres server
 * running, and they kept the lock file they had inherited, so every later run waited on it.
 * Both had left the run's process group: `timeout` leads a group of its own, and pg_ctl starts
 * its server in a session of its own and ends, so the server loses its parent too.
 * A cancel ends every program the run started, wherever it moved to, and nothing else.
 * Fixture: the real native wrapper and supervisor, task channel, command process and process
 * table; a perl program holding a real flock that starts one program in a group of its own and,
 * as pg_ctl does, one in a session of its own whose starter ends; a second program outside the run.
 * Failure: the lock still held after the cancel answers, or the program outside the run ended.
 * The supervisor that keeps such a server tied to its run still answers its program's own exit
 * status as soon as that program ends, whether what it started has ended or lives on
 * (docs/heavy-runs.md, "Asking and running").
 */
describe("programs a cancelled run started outside its group (#2982)", () => {
  const PROGRAM = `use Fcntl ':flock'; use POSIX (); $^F = 100; $| = 1;
open(my $lock, '>', $ARGV[0]) or die "open: $!"; flock($lock, LOCK_EX) or die "flock: $!";
my $own = fork() // die "fork: $!";
if ($own == 0) { setpgrp(0, 0) or die "setpgrp: $!"; sleep 600; exit 0 }
my $server = 0;
if ($ARGV[1] eq 'server') {
  pipe(my $from, my $to) or die "pipe: $!";
  my $starter = fork() // die "fork: $!";
  if ($starter == 0) {
    my $pid = fork() // die "fork: $!";
    if ($pid) { print $to "$pid\\n"; close $to; POSIX::_exit(0) }
    POSIX::setsid(); sleep 600; exit 0;
  }
  close $to; $server = <$from> + 0; waitpid($starter, 0);
}
print "started $own $server\\n"; sleep 600;`;
  const TRY_LOCK = `use Fcntl ':flock'; open(my $lock, '>', $ARGV[0]) or die "open: $!";
print flock($lock, LOCK_EX | LOCK_NB) ? "free" : "held";`;

  const LEFT = `use POSIX (); $| = 1;
my @pids;
for my $seconds (0, 600) {
  pipe(my $from, my $to); my $starter = fork() // die "fork: $!";
  if ($starter == 0) {
    my $pid = fork() // die "fork: $!";
    if ($pid) { print $to $pid; close $to; POSIX::_exit(0) }
    POSIX::setsid(); close $to; close STDOUT; close STDERR; sleep $seconds; exit 0;
  }
  close $to; my $pid = <$from> + 0; waitpid($starter, 0);
  push @pids, $pid; print "$pid\\n";
}
my $until = time + 5;
select(undef, undef, undef, 0.05) while kill(0, $pids[0]) && time < $until;
die "orphan $pids[0] was not collected" if kill(0, $pids[0]);
exit 7;`;

  const living = async (pids: number[]) =>
    ((await readProcesses()) ?? []).filter((row) => pids.includes(row.pid) && !row.exited);

  // A Mac hands a program whose starter ended to launchd at once, and no reading of its
  // process table can tie that program to the run any more (docs/heavy-runs.md, "Cancelling a run").
  const starts = process.platform === "linux" ? ["group", "server"] : ["group"];
  it.each(starts)("ends them and frees the lock they held: %s", async (kind) => {
    const dir = scratchDir("infinitary-load-outside-");
    const lock = join(dir, "check.lock");
    const line = new LoadLine({
      stateFile: join(dir, "load.json"),
      now: stillClock,
      wallClock: stillClock,
    });
    lines.push(line);
    line.observe(busy, null);
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(entry),
      binDir: bin,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
    });
    channels.push(channel);
    const shell = channel.grant("INF-2982", { load: line.forTask("INF-2982") });
    const bystander = spawn("perl", ["-e", "sleep 600"], { stdio: "ignore", detached: true });
    const program = run(shell, dir, ["perl", "-e", PROGRAM, lock, kind]);
    let outside: number[] = [];
    try {
      await expect.poll(program.output, { timeout: 15_000 }).toMatch(/^started \d+ \d+\n$/);
      outside = program.output().trim().split(" ").slice(1).map(Number).filter(Boolean);
      const [held] = line.forTask("INF-2982").groups();
      if (!held?.id) throw new Error("the run holds a place");
      const before = await living(outside);
      expect(before.map((row) => row.group === held.pid)).toEqual(outside.map(() => false));

      const stopped = await command(shell, dir, ["cancel", held.id]);
      expect(stopped.stdout).toContain(`cancelled: ${held.id}\nwas: running\nsignal: TERM`);
      expect((await exec("perl", ["-e", TRY_LOCK, lock])).stdout).toBe("free");
      expect(await living(outside)).toEqual([]);
      expect(await living([bystander.pid ?? 0])).toHaveLength(1);
      expect(line.snapshot().runs).toEqual([]);
    } finally {
      for (const row of await living(outside)) process.kill(row.pid, "SIGKILL");
      bystander.kill("SIGKILL");
      program.child.stdin.end();
      channel.close();
      await program.ended;
    }
  });

  it("answers a program's own status while a server it started lives on", async () => {
    const dir = scratchDir("infinitary-load-server-left-");
    const supervisor = resolve(bin, "../../vendor/load-bin/infinitary-load-supervisor");
    // No receipt reaches a line here, so its script is one that ends at once.
    const receipt = join(dir, "receipt");
    writeFileSync(receipt, "exit 0\n");
    const child = spawn(supervisor, [receipt, "hold", "perl", "-e", LEFT], {
      env: hostEnv(),
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    let printed = "";
    child.stdout.on("data", (chunk) => {
      printed += chunk.toString();
    });
    const [code] = await once(child, "close");
    const [, server] = printed.trim().split("\n").map(Number);
    const left = await living([server ?? 0]);
    for (const row of left) process.kill(row.pid, "SIGKILL");
    expect(left).toHaveLength(1);
    expect(code).toBe(7);
  });

  it("spares a shared runtime and its child while ending the task's own runtime through real readers", async () => {
    const dir = scratchDir("infinitary-load-runtime-");
    const taskDir = join(dir, "task-area");
    const outsideDir = join(dir, "shared-area");
    const bins = join(dir, "bins");
    mkdirSync(taskDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(bins, { recursive: true });
    // Shebang perl scripts set Linux /proc/<pid>/stat comm (and Mac ps comm) to the script's own
    // filename, unlike Node which resets its process name.
    const runtimeBody = `#!/usr/bin/perl
use POSIX ();
my $fd_dir = -d "/proc/$$/fd" ? "/proc/$$/fd" : (-d "/dev/fd" ? "/dev/fd" : "");
if ($fd_dir && opendir(my $dh, $fd_dir)) {
  my @fds = grep { /^\\d+$/ && $_ > 2 } readdir($dh);
  closedir($dh);
  for my $fd (@fds) { POSIX::close($fd); }
}
sub birth_of {
  my ($p) = @_;
  if (open(my $s, '<', "/proc/$p/stat")) {
    my $line = <$s> // "";
    close $s;
    $line =~ s/^.*\\)\\s+// or return "";
    my @fields = split(/\\s+/, $line);
    return defined($fields[19]) ? "linux:$fields[19]" : "";
  }
  local $ENV{LC_ALL} = "C";
  my $out = \`/bin/ps -p $p -o lstart= 2>/dev/null\`;
  $out //= "";
  $out =~ s/^\\s+|\\s+$//g;
  return $out;
}
open(my $f, '>', $ARGV[0]) or die "open: $!";
my $sub = 0;
my $sub_birth = "";
if ($ARGV[1] eq 'child') {
  $sub = fork() // die "fork: $!";
  if ($sub == 0) {
    close $f;
    POSIX::setsid();
    sleep 600;
    exit 0;
  }
  $sub_birth = birth_of($sub);
}
open(my $m, '>', $ARGV[2]) or die "marker: $!";
print $m "$sub\\t$sub_birth\\n";
close $m;
sleep 600;
`;
    const fakeDocker = join(bins, "dockerd");
    const fakeQemu = join(bins, "qemu-system-x86");
    writeFileSync(fakeDocker, runtimeBody);
    writeFileSync(fakeQemu, runtimeBody);
    chmodSync(fakeDocker, 0o755);
    chmodSync(fakeQemu, 0o755);
    const sharedDisk = join(outsideDir, "shared.img");
    const ownDisk = join(taskDir, "own.img");
    const launcherScript = join(dir, "start-runtimes.mjs");
    const pidsFile = join(dir, "spawned-pids");
    writeFileSync(
      launcherScript,
      `import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const sharedMarker = process.argv[5];
const ownMarker = process.argv[6];
const pidsPath = process.argv[8];
const birthOf = (pid) => {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/);
    return rest[19] ? "linux:" + rest[19] : "";
  } catch {
    try {
      return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      }).trim();
    } catch {
      return "";
    }
  }
};
const shared = spawn(process.argv[2], [process.argv[4], "child", sharedMarker], { detached: true, stdio: "ignore" });
const own = spawn(process.argv[3], [process.argv[7], "", ownMarker], { detached: true, stdio: "ignore" });
const entries = [shared.pid, own.pid]
  .filter(Boolean)
  .map((pid) => {
    const birth = birthOf(pid);
    return birth ? pid + "\\t" + birth : "";
  })
  .filter(Boolean);
writeFileSync(pidsPath, entries.join("\\n") + "\\n");
const waitFile = (path, timeoutMs = 10_000) => new Promise((resolve, reject) => {
  const deadline = Date.now() + timeoutMs;
  const timer = setInterval(() => {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (text) { clearInterval(timer); resolve(text); return; }
    }
    if (Date.now() >= deadline) {
      clearInterval(timer);
      reject(new Error("timed out waiting for " + path));
    }
  }, 50);
});
let subLine = "";
try {
  subLine = await waitFile(sharedMarker);
  await waitFile(ownMarker);
} catch (error) {
  // Parent finally owns birth-verified fixture cleanup so detached PIDs are never killed twice.
  console.error(String(error));
  process.exit(1);
}
const sub = subLine.split("\\t")[0];
console.log("ready", shared.pid, sub, own.pid);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
const guard = setTimeout(() => process.exit(0), 60_000);
guard.unref();
`,
    );
    const line = new LoadLine({
      stateFile: join(dir, "load.json"),
      now: stillClock,
      wallClock: stillClock,
      taskFolders: () => [taskDir],
    });
    lines.push(line);
    line.observe(busy, null);
    const channel = await AxiChannel.open({
      spawner: forkChildProcess(entry),
      binDir: bin,
      version: "9.9.9-test",
      keysDir: join(dir, "keys"),
    });
    channels.push(channel);
    const shell = channel.grant("INF-2982", { load: line.forTask("INF-2982") });
    const sharedMarker = join(dir, "shared-ready");
    const ownMarker = join(dir, "own-ready");
    const program = run(shell, dir, [
      process.execPath,
      launcherScript,
      fakeDocker,
      fakeQemu,
      sharedDisk,
      sharedMarker,
      ownMarker,
      ownDisk,
      pidsFile,
    ]);
    try {
      await expect.poll(program.output, { timeout: 15_000 }).toMatch(/^ready \d+ \d+ \d+\n$/);
      const [sharedPid, childPid, ownPid] = program.output().trim().split(" ").slice(1).map(Number);
      const [held] = line.forTask("INF-2982").groups();
      if (!held?.id) throw new Error("the run holds a place");

      const stopped = await command(shell, dir, ["cancel", held.id]);
      expect(stopped.stdout).toContain(`cancelled: ${held.id}\nwas: running\nsignal: TERM`);
      expect(stopped.stdout).toContain(`dockerd (process ${sharedPid})`);
      expect((await living([sharedPid ?? 0, childPid ?? 0])).map((row) => row.pid).sort()).toEqual(
        [sharedPid ?? 0, childPid ?? 0].sort(),
      );
      expect(await living([ownPid ?? 0])).toEqual([]);
      expect(line.snapshot().runs).toEqual([]);
    } finally {
      // Clean up using only launch-time verified identities recorded at spawn, never a
      // post-readiness sample that could match a recycled PID.
      const tracked = new Map<number, string>();
      for (const path of [pidsFile, sharedMarker]) {
        try {
          for (const rawLine of readFileSync(path, "utf8").split("\n")) {
            const tab = rawLine.indexOf("\t");
            if (tab <= 0) continue;
            const pid = Number(rawLine.slice(0, tab).trim());
            const birth = rawLine.slice(tab + 1).trim();
            if (Number.isSafeInteger(pid) && pid > 1 && birth) tracked.set(pid, birth);
          }
        } catch {
          // Startup did not reach writing this file.
        }
      }
      if (tracked.size > 0) {
        for (const row of await living([...tracked.keys()])) {
          if (tracked.get(row.pid) === row.started) {
            try {
              process.kill(row.pid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }
        }
      }
      program.child.stdin.end();
      channel.close();
      const settled = await Promise.race([
        program.ended.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
      ]);
      if (!settled) {
        try {
          if (program.child.pid) process.kill(-program.child.pid, "SIGKILL");
        } catch {
          try {
            program.child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }
        await Promise.race([
          program.ended,
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
    }
  });
});
