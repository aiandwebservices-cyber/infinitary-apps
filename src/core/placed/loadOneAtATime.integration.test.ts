import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ResourceObservation } from "@shared/resources";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { AxiChannel, type TaskShell } from "../axi/channel";
import { hostEnv } from "../hostEnv";
import { forkChildProcess } from "../sql/forkChildProcess";
import { LoadLine, loadGroupExists } from "./loadLine";
import { readProcesses } from "./processResources";

const exec = promisify(execFile);

vi.setConfig({ testTimeout: 35_000 });

// Outside request #2983, through the command a crewmate runs: `infinitary-load-axi run
// --one-at-a-time <name>` starts one run of a name at a time, whichever task each is of, and a
// waiting one keeps its place in line without holding processors or memory until it starts.
// Fixture: the real native wrapper, task channel, command process and process groups; the
// recorded ordinary-use Mac reading (loadLine.integration.test.ts), which has room for all.
// Failure: a second run of the name starts beside the first or out of turn, a run of no name
// waits for them, or a wrapper that drops the name and starts its program at once.
const reading: ResourceObservation = {
  epoch: "4f0c2a8e-6b1d-4c3e-9a57-2d8f1e0b7c64",
  sequence: 1,
  status: "sampled",
  sampleMs: 250,
  cpu: { logicalCpus: 10, idleFraction: 0.77 },
  memory: {
    totalBytes: 25_165_824 * 1024,
    freeBytes: 356_672 * 1024,
    purgeableBytes: 335_184 * 1024,
    fileBackedBytes: 6_852_624 * 1024,
  },
};
const stillClock = () => 0;
const bin = resolve(__dirname, "../../../resources/axi-bin");
const stops: (() => unknown)[] = [];
let entry: string;
beforeAll(async () => {
  entry = await bundleAxiProcess();
}, 60_000);
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

async function openApp(dir: string) {
  const line = new LoadLine({
    stateFile: join(dir, "load.json"),
    now: stillClock,
    wallClock: stillClock,
  });
  stops.push(async () => {
    line.dispose();
    await line.written();
  });
  line.observe(reading, null);
  const channel = await AxiChannel.open({
    spawner: forkChildProcess(entry),
    binDir: bin,
    version: "9.9.9-test",
    keysDir: join(dir, "keys"),
  });
  stops.push(() => channel.close());
  /** Runs a program until its input closes; `flags` go before the `--`. */
  const run = (taskId: string, flags: string[], argv = ["/bin/sh", "-c", "echo started; cat"]) => {
    const shell = channel.grant(taskId, { load: line.forTask(taskId) });
    const child = spawn(
      join(bin, "infinitary-load-axi"),
      ["run", "--processors", "2", "--memory-mib", "64", ...flags, "--", ...argv],
      {
        cwd: dir,
        // Keep killed receipt-worker temp files inside the test's own folder (loadRestart.integration.test.ts).
        env: hostEnv({ ...shell.env, TMPDIR: dir }),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk.toString();
    });
    const ended = once(child, "close").then(([code]) => code as number | null);
    stops.push(async () => {
      child.stdin.end();
      await ended;
    });
    return {
      shell,
      finish: () => child.stdin.end(),
      output: () => output,
      errors: () => errors,
      ended,
    };
  };
  const command = async (shell: TaskShell, args: string[]) => {
    const { stdout, stderr } = await exec(join(bin, "infinitary-load-axi"), args, {
      cwd: dir,
      env: hostEnv({ ...shell.env, TMPDIR: dir }),
      encoding: "utf8",
    });
    return { stdout, stderr };
  };
  const states = () => line.snapshot().runs.map((each) => [each.taskId, each.state, each.ahead]);
  const close = async () => {
    channel.close();
    line.dispose();
    await line.written();
  };
  return { dir, line, channel, run, command, states, close };
}

async function setup() {
  return openApp(scratchDir("infinitary-load-name-"));
}

describe("infinitary-load-axi run --one-at-a-time", () => {
  it("starts one run of a name at a time in the order asked, while a run of no name goes at once", async () => {
    const f = await setup();
    const name = ["--one-at-a-time", "staging-check"];
    const first = f.run("first", name);
    await expect.poll(first.output).toBe("started\n");
    const second = f.run("second", name);
    await expect.poll(second.errors).toContain("ahead: 1\n");
    const third = f.run("third", name);
    await expect.poll(third.errors).toContain("ahead: 2\n");
    const other = f.run("other", []);
    await expect.poll(other.output).toBe("started\n");
    expect(f.states()).toEqual([
      ["first", "running", 0],
      ["second", "waiting", 1],
      ["third", "waiting", 2],
      ["other", "running", 0],
    ]);
    expect(second.errors()).toContain("Another run named staging-check is going on this computer");
    expect([second.output(), third.output()]).toEqual(["", ""]);

    first.finish();
    expect(await first.ended).toBe(0);
    await expect.poll(second.output, { timeout: 15_000 }).toBe("started\n");
    expect(third.output()).toBe("");
    second.finish();
    expect(await second.ended).toBe(0);
    await expect.poll(third.output, { timeout: 15_000 }).toBe("started\n");
    console.info(
      "One at a time proof",
      JSON.stringify({ second: second.errors(), third: third.errors() }),
    );
  });

  it("starts nothing for a missing, empty, repeated or unusable name", async () => {
    const f = await setup();
    const once = "Give --one-at-a-time once, with a name.";
    const refused = [
      [["--one-at-a-time"], once],
      [["--one-at-a-time", ""], once],
      [["--one-at-a-time", "--help"], once],
      [["--one-at-a-time", "-bad"], once],
      [["--one-at-a-time", "a", "--one-at-a-time", "b"], once],
      [["--one-at-a-time", "two words"], "Name what goes one at a time with 1 to 64 letters"],
    ] as const;
    for (const [flags, words] of refused) {
      const run = f.run("refused", [...flags]);
      expect(await run.ended).toBe(2);
      expect(run.errors()).toContain(words);
      expect(run.output()).toBe("");
    }
    expect(f.states()).toEqual([]);
  });

  it("says the name does not apply to a command its project lists as taking its own place", async () => {
    const f = await setup();
    mkdirSync(join(f.dir, ".git"));
    mkdirSync(join(f.dir, ".infinitary"));
    writeFileSync(
      join(f.dir, ".infinitary", "settings.json"),
      JSON.stringify({ ownPlaceCommands: ["/bin/echo listed"] }),
    );
    const run = f.run("listed", ["--one-at-a-time", "checks"], ["/bin/echo", "listed"]);
    expect(await run.ended).toBe(0);
    expect(run.output()).toBe("listed\n");
    expect(run.errors()).toContain("--one-at-a-time does not apply to it");
  });

  it("frees the name after a cancel and after a holder's group crashes", async () => {
    const f = await setup();
    const name = ["--one-at-a-time", "cancel-or-crash"];
    const first = f.run("first", name);
    await expect.poll(first.output).toBe("started\n");
    const [firstGroup] = f.line.forTask("first").groups();
    if (!firstGroup) throw new Error("first run holds a place");

    const second = f.run("second", name);
    await expect.poll(second.errors).toContain("ahead: 1\n");
    expect(second.output()).toBe("");

    // Cancel frees the name for the waiting run.
    const cancelled = await f.command(first.shell, ["cancel", firstGroup.id]);
    expect(cancelled.stdout).toContain(`cancelled: ${firstGroup.id}`);
    expect(await first.ended).toBe(143);
    await expect.poll(second.output, { timeout: 15_000 }).toBe("started\n");

    const [secondGroup] = f.line.forTask("second").groups();
    if (!secondGroup) throw new Error("second run holds a place");
    const third = f.run("third", name);
    await expect.poll(third.errors).toContain("ahead: 1\n");
    expect(third.output()).toBe("");

    // An outright crash (SIGKILL of the holder's process group) frees the name too.
    process.kill(-secondGroup.pid, "SIGKILL");
    await expect.poll(() => loadGroupExists(secondGroup.pid)).toBe(false);
    f.line.observe(reading, await readProcesses());
    await expect.poll(third.output, { timeout: 15_000 }).toBe("started\n");
    third.finish();
    expect(await third.ended).toBe(0);
  });

  it("keeps a surviving holder's name across an app restart, and frees it once the holder ends", async () => {
    const dir = scratchDir("infinitary-load-name-restart-");
    const name = ["--one-at-a-time", "restart-check"];
    const before = await openApp(dir);
    const first = before.run("first", name);
    await expect.poll(first.output).toBe("started\n");
    const [firstGroup] = before.line.forTask("first").groups();
    if (!firstGroup) throw new Error("first run holds a place");

    // App restarts while the holder's group still lives: the restored hold still guards the name.
    await before.close();
    const middle = await openApp(dir);
    middle.line.observe(reading, await readProcesses());
    const other = middle.run("other", []);
    await expect.poll(other.output).toBe("started\n");
    const second = middle.run("second", name);
    await expect.poll(second.errors).toContain("ahead: 1\n");
    expect(second.errors()).toContain("Another run named restart-check is going on this computer");
    expect(second.output()).toBe("");
    other.finish();
    expect(await other.ended).toBe(0);

    // App restarts again while the holder crashes away: reopening sees the group gone and frees the name.
    await middle.close();
    process.kill(-firstGroup.pid, "SIGKILL");
    expect(await first.ended).not.toBe(0);
    expect(await second.ended).not.toBe(0);
    await expect.poll(() => loadGroupExists(firstGroup.pid)).toBe(false);

    const after = await openApp(dir);
    after.line.observe(reading, await readProcesses());
    await expect.poll(() => after.states()).toEqual([]);
    const third = after.run("third", name);
    await expect.poll(third.output, { timeout: 15_000 }).toBe("started\n");
    third.finish();
    expect(await third.ended).toBe(0);
  });
});
