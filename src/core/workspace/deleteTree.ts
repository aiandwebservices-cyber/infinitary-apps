import { mountRefusal } from "../folderMounts";
import { hostEnv } from "../hostEnv";
import { startProgram } from "../programThread";
import { removeUnlocking } from "../removePastRefusals";
import { atUtilityQos } from "../utilityQos";

/**
 * `rm -rf` below the UI (../utilityQos.ts), which goes on past what refuses,
 * then in process for what it left and where there is no `rm`. Never a
 * folder something is mounted in, which `rm` would empty. Runs through
 * `startProgram` so Linux avoids forking inside the main process.
 */
export async function deleteTree(dir: string): Promise<unknown[]> {
  const mounted = await mountRefusal(dir);
  if (mounted) return [mounted];
  const command = atUtilityQos("rm", ["-rf", dir]);
  const end = await startProgram({
    file: command.file,
    args: command.args,
    env: hostEnv(),
    maxBuffer: 64 * 1024,
  }).ended;
  if (!end.error && !end.over && end.code === 0) return [];
  return removeUnlocking(dir);
}

/** Deletes a folder where it stands, read-only folders in it included, or throws what refuses. */
export async function removeInPlace(dir: string): Promise<void> {
  const refusals = await removeUnlocking(dir);
  if (refusals.length > 0) throw refusals[0];
}
