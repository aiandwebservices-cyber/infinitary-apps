import { spawn } from "node:child_process";
import {
  createPrograms,
  type ProgramAnswer,
  type ProgramControl,
  type ProgramOrder,
} from "./programThread";

/**
 * The small kept process that runs the app's one-shot programs on Linux
 * (./programThread.ts): runs under Electron's `utilityProcess` in the app and
 * under a plain `fork` in tests, keeping a small address space (~40 MB) so
 * Linux `fork()` inside `uv_spawn` never locks the 1-2 GB main process's
 * memory map.
 */

type Port = {
  send: (message: ProgramAnswer | { id: number; pids: number[] }) => void;
  listen: (listener: (message: unknown) => void) => void;
  onClose: (listener: () => void) => void;
};

function parentPort(): Port {
  const electronPort = (
    process as unknown as {
      parentPort?: {
        postMessage: (message: unknown) => void;
        on: (event: string, listener: (event: { data?: unknown }) => void) => void;
      };
    }
  ).parentPort;
  if (electronPort) {
    return {
      send: (message) => electronPort.postMessage(message),
      listen: (listener) => electronPort.on("message", (event) => listener(event.data)),
      onClose: (listener) => electronPort.on("close", listener),
    };
  }
  if (process.send) {
    const send = process.send.bind(process);
    return {
      send: (message) => {
        send(message);
      },
      listen: (listener) => process.on("message", listener),
      onClose: (listener) => process.on("disconnect", listener),
    };
  }
  throw new Error("the program runner process has no parent to answer");
}

const port = parentPort();
const running = createPrograms(spawn, (end) => port.send(end));

port.listen((message) => {
  const order = message as Partial<ProgramControl> | null;
  if (!order || typeof order.id !== "number") return;
  if ("stop" in order && order.stop) running.stop(order.id);
  else if ("sayStarted" in order && order.sayStarted)
    port.send({ id: order.id, pids: running.pids() });
  else running.run(order as ProgramOrder);
});

port.onClose(() => {
  running.stopAll();
  process.exit(0);
});
