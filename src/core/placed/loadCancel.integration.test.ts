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
 * #2982: cancel ends every program a run started outside its process group (separate group or
 * detached session) and frees inherited locks while sparing unrelated programs and shared runtimes.
 * The supervisor still returns the payload's own exit status immediately (docs/heavy-runs.md).
 */
describe("programs a cancelled run started outside its group (#2982)", () => {
  const PROGRAM = `use Fcntl ':flock'; use POSIX (); $^F = 100; $| = 1;
open(my $lock, '>', $ARGV[0]) or die $!; flock($lock, LOCK_EX) or die $!;
my $own = fork() // die $!;
if ($own == 0) { setpgrp(0, 0) or die $!; sleep 600; exit 0 }
my $server = 0;
if ($ARGV[1] eq 'server') {
  pipe(my $r, my $w) or die $!; my $s = fork() // die $!;
  if ($s == 0) { my $p = fork() // die $!; if ($p) { print $w "$p\\n"; close $w; POSIX::_exit(0) } POSIX::setsid(); sleep 600; exit 0 }
  close $w; $server = <$r> + 0; waitpid($s, 0);
}
print "started $own $server\\n"; sleep 600;`;
  const TRY_LOCK = `use Fcntl ':flock'; open(my $l, '>', $ARGV[0]) or die $!; print flock($l, LOCK_EX | LOCK_NB) ? "free" : "held";`;
  const LEFT = `use POSIX (); $| = 1; my @pids;
for my $sec (0, 600) {
  pipe(my $r, my $w); my $s = fork() // die $!;
  if ($s == 0) { my $p = fork() // die $!; if ($p) { print $w $p; close $w; POSIX::_exit(0) } POSIX::setsid(); close $w; close STDOUT; close STDERR; sleep $sec; exit 0 }
  close $w; my $p = <$r> + 0; waitpid($s, 0); push @pids, $p; print "$p\\n";
}
my $until = time + 5; select(undef, undef, undef, 0.05) while kill(0, $pids[0]) && time < $until;
die "orphan $pids[0] was not collected" if kill(0, $pids[0]); exit 7;`;

  const living = async (pids: number[]) =>
    ((await readProcesses()) ?? []).filter((row) => pids.includes(row.pid) && !row.exited);

  const openEnv = async (dir: string, taskFolders?: () => string[]) => {
    const line = new LoadLine({
      stateFile: join(dir, "load.json"),
      now: stillClock,
      wallClock: stillClock,
      taskFolders,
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
    return { line, channel, shell: channel.grant("INF-2982", { load: line.forTask("INF-2982") }) };
  };

  // A Mac hands a program whose starter ended to launchd at once, and no reading of its
  // process table can tie that program to the run any more (docs/heavy-runs.md, "Cancelling a run").
  const starts = process.platform === "linux" ? ["group", "server"] : ["group"];
  it.each(starts)("ends them and frees the lock they held: %s", async (kind) => {
    const dir = scratchDir("infinitary-load-outside-");
    const lock = join(dir, "check.lock");
    const { line, channel, shell } = await openEnv(dir);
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
    for (const d of [taskDir, outsideDir, bins]) mkdirSync(d, { recursive: true });
    // Shebang perl scripts set Linux/Mac comm to the script filename, close inherited fds > 2,
    // and write launch-time pid\tbirth records into their marker files.
    const runtimeBody = `#!/usr/bin/perl
use POSIX ();
my $fd = -d "/proc/$$/fd" ? "/proc/$$/fd" : (-d "/dev/fd" ? "/dev/fd" : "");
if ($fd && opendir(my $dh, $fd)) { POSIX::close($_) for grep { /^\\d+$/ && $_ > 2 } readdir($dh); closedir($dh); }
sub birth_of {
  my ($p) = @_;
  if (open(my $s, '<', "/proc/$p/stat")) { my $l = <$s> // ""; close $s; return ($l =~ s/^.*\\)\\s+// && defined((split(/\\s+/, $l))[19])) ? "linux:" . (split(/\\s+/, $l))[19] : ""; }
  local $ENV{LC_ALL} = "C"; my $o = \`/bin/ps -p $p -o lstart= 2>/dev/null\` // ""; $o =~ s/^\\s+|\\s+$//g; return $o;
}
POSIX::setsid() if $ARGV[1] eq 'direct';
open(my $f, '>', $ARGV[0]) or die $!;
my ($sub, $sb) = (0, "");
if ($ARGV[1] eq 'child') { $sub = fork() // die $!; if ($sub == 0) { close $f; POSIX::setsid(); sleep 600; exit 0 } $sb = birth_of($sub); }
open(my $m, '>', $ARGV[2]) or die $!; print $m "$$\\t" . birth_of($$) . "\\n"; print $m "$sub\\t$sb\\n" if $sub; close $m;
if ($ARGV[1] eq 'direct') { select((select(STDOUT), $| = 1)[0]); print "direct $$\\n"; }
sleep 600;
`;
    const [fakeDocker, fakeQemu] = [join(bins, "dockerd"), join(bins, "qemu-system-x86")] as const;
    for (const f of [fakeDocker, fakeQemu]) {
      writeFileSync(f, runtimeBody);
      chmodSync(f, 0o755);
    }
    const launcherScript = join(dir, "start-runtimes.mjs");
    writeFileSync(
      launcherScript,
      `import { spawn } from "node:child_process"; import { existsSync, readFileSync } from "node:fs";
const [,, dBin, qBin, sDisk, sMark, oMark, oDisk] = process.argv;
const shared = spawn(dBin, [sDisk, "child", sMark], { detached: true, stdio: "ignore" });
const own = spawn(qBin, [oDisk, "", oMark], { detached: true, stdio: "ignore" });
const waitLines = (p, n) => new Promise((res, rej) => { const end = Date.now() + 10_000; const t = setInterval(() => { const l = existsSync(p) ? readFileSync(p, "utf8").trim().split("\\n").filter(Boolean) : []; if (l.length >= n) { clearInterval(t); res(l); } else if (Date.now() >= end) { clearInterval(t); rej(new Error("timeout " + p)); } }, 50); });
try { const [, sub] = await waitLines(sMark, 2); await waitLines(oMark, 1); console.log("ready", shared.pid, sub.split("\\t")[0], own.pid); } catch (err) { console.error(String(err)); process.exit(1); }
process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); setTimeout(() => process.exit(0), 60_000).unref();`,
    );
    const { line, channel, shell } = await openEnv(dir, () => [taskDir]);
    const [sharedMarker, ownMarker, directMarker] = [
      join(dir, "shared-ready"),
      join(dir, "own-ready"),
      join(dir, "direct-ready"),
    ] as const;
    const cancelHeld = async (sig: "TERM" | "KILL", expectedSharedPid: number) => {
      const [held] = line.forTask("INF-2982").groups();
      if (!held?.id) throw new Error("the run holds a place");
      const stopped = await command(shell, dir, ["cancel", held.id]);
      expect(stopped.stdout).toContain(`cancelled: ${held.id}\nwas: running\nsignal: ${sig}`);
      expect(stopped.stdout).toContain(`dockerd (process ${expectedSharedPid})`);
      expect(line.snapshot().runs).toEqual([]);
    };
    const start = (argv: string[]) => run(shell, dir, argv);
    const program = start([
      process.execPath,
      launcherScript,
      fakeDocker,
      fakeQemu,
      join(outsideDir, "shared.img"),
      sharedMarker,
      ownMarker,
      join(taskDir, "own.img"),
    ]);
    let directProg: ReturnType<typeof run> | undefined;
    let sepProg: ReturnType<typeof run> | undefined;
    const within = <T>(p: Promise<T>, ms: number, fallback: T) =>
      Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
    try {
      await expect.poll(program.output, { timeout: 15_000 }).toMatch(/^ready \d+ \d+ \d+\n$/);
      const [sharedPid, childPid, ownPid] = program.output().trim().split(" ").slice(1).map(Number);
      await cancelHeld("TERM", sharedPid ?? 0);
      expect((await living([sharedPid ?? 0, childPid ?? 0])).map((r) => r.pid).sort()).toEqual(
        [sharedPid ?? 0, childPid ?? 0].sort(),
      );
      expect(await living([ownPid ?? 0])).toEqual([]);

      // Direct payload detaching via setsid under compiled supervisor must not get relayed TERM on cancel.
      directProg = start([fakeDocker, join(outsideDir, "direct.img"), "direct", directMarker]);
      await expect.poll(directProg.output, { timeout: 15_000 }).toMatch(/^direct \d+\n$/);
      const directPid = Number(directProg.output().trim().split(" ")[1]);
      await cancelHeld("KILL", directPid);
      expect((await living([directPid])).map((r) => r.pid)).toEqual([directPid]);

      // Ordinary SIGTERM (outside cancel) still forwards through load-supervisor to a separate-group payload.
      sepProg = start(["perl", "-MPOSIX", "-e", 'POSIX::setsid();$|=1;print"sep $$\\n";sleep 600']);
      await expect.poll(sepProg.output, { timeout: 15_000 }).toMatch(/^sep \d+\n$/);
      const sepPid = Number(sepProg.output().trim().split(" ")[1]);
      sepProg.child.kill("SIGTERM");
      expect(await within<number | null | string>(sepProg.ended, 3_000, "timeout")).toBe(143);
      expect(await living([sepPid])).toEqual([]);
    } finally {
      // Clean up using only launch-time verified pid\tbirth records from marker files.
      const tracked = new Map<number, string>();
      for (const path of [sharedMarker, ownMarker, directMarker])
        try {
          for (const l of readFileSync(path, "utf8").split("\n")) {
            const [pidText, birth] = l.split("\t");
            const pid = Number(pidText?.trim());
            if (Number.isSafeInteger(pid) && pid > 1 && birth?.trim())
              tracked.set(pid, birth.trim());
          }
        } catch {}
      const tryKill = (pid: number) => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      };
      if (tracked.size)
        for (const row of await living([...tracked.keys()]))
          if (tracked.get(row.pid) === row.started) tryKill(row.pid);
      channel.close();
      for (const prog of [program, directProg, sepProg]) {
        if (!prog) continue;
        prog.child.stdin.end();
        if (
          !(await within(
            prog.ended.then(() => true),
            5_000,
            false,
          ))
        ) {
          if (prog.child.pid) tryKill(-prog.child.pid);
          tryKill(prog.child.pid ?? -1);
        }
      }
    }
  });
});
