import { join } from "node:path";
import type { HostChildProcess, HostChildSpawner } from "@core/host";
import { hostEnv } from "@core/hostEnv";
import { hostPlatform } from "@core/platform";
import { runProgramsApart } from "@core/programThread";
import { utilityProcess } from "electron";
import { stopsWithoutWaiting } from "./stopWithoutWaiting";

/**
 * On Linux, runs the app's one-shot programs (`git`, `journalctl`, polkit) in
 * a small kept utility process (`programRunnerProcess.js`) rather than a
 * worker thread inside the 1-2 GB main process, whose address space Linux's
 * `fork()` otherwise locks on every spawn.
 */
export function runProgramsInUtilityProcess(mainDir: string): void {
  if (hostPlatform() !== "linux") return;
  runProgramsApart(programRunnerSpawner(join(mainDir, "programRunnerProcess.js")));
}

function programRunnerSpawner(entryPath: string): HostChildSpawner {
  return {
    spawn: (): HostChildProcess => {
      const child = stopsWithoutWaiting(
        utilityProcess.fork(entryPath, [], {
          // i18n-exempt: System process name, not app interface text.
          serviceName: "Infinitary Programs",
          stdio: "ignore",
          env: hostEnv(),
        }),
        0,
      );
      let exited = false;
      const exitListeners: ((code: number | null) => void)[] = [];
      child.once("exit", (code) => {
        exited = true;
        for (const listener of exitListeners) listener(code);
      });
      return {
        get pid() {
          return child.pid;
        },
        postMessage: (message) => {
          if (!exited) child.postMessage(message);
        },
        onMessage: (listener) => child.on("message", listener),
        onExit: (listener) => {
          exitListeners.push(listener);
        },
        kill: () => {
          if (!exited) child.kill();
        },
      };
    },
  };
}
