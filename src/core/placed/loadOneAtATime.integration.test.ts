import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ResourceObservation } from "@shared/resources";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { AxiChannel } from "../axi/channel";
import { hostEnv } from "../hostEnv";
import { forkChildProcess } from "../sql/forkChildProcess";
import { LoadLine } from "./loadLine";

vi.setConfig({ testTimeout: 35_000 });

// The captain's ask, through the command a crewmate runs: `infinitary-load-axi run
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

async function setup() {
  const dir = scratchDir("infinitary-load-name-");
  const line = new LoadLine({
    stateFile: join(dir, "load.json"),
    now: stillClock,
    wallClock: stillClock,
  });
  stops.push(() => line.dispose());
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
    const child = spawn(
      join(bin, "infinitary-load-axi"),
      ["run", "--processors", "2", "--memory-mib", "64", ...flags, "--", ...argv],
      {
        cwd: dir,
        env: hostEnv(channel.grant(taskId, { load: line.forTask(taskId) }).env),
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
    return { finish: () => child.stdin.end(), output: () => output, errors: () => errors, ended };
  };
  const states = () => line.snapshot().runs.map((each) => [each.taskId, each.state, each.ahead]);
  return { dir, run, states };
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
      [["--one-at-a-time", ""], once],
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
});
