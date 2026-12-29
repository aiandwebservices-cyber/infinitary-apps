# Heavy runs that go one at a time

Outside request #2983 asked for heavy runs that share a resource such as a database or lock file to run one at a time on a computer while waiting runs keep their place and reserve nothing (`docs/heavy-runs.md`, "Runs that go one at a time").

- The command help's one home remains `loadAxi` (`src/core/axi/loadCommands.ts`): `run` and `claim` accept `--one-at-a-time <name>`, the `run` description and the bare `infinitary-load-axi` help explain it, and `SCHEDULER_OFF_HELP` notes that runs sharing a `--one-at-a-time` name still wait when another run of that name is going.
- The waiting wrapper's wait answer lives in `loadNameWords` (`src/core/placed/loadWords.ts`), printed as `oneAtATime` while another run of that name is going.
- Neither the first mate's fixed prompt nor the crewmate's fixed prompt changes (0 fixed-context tokens added).

## Served sentence ledger

- Altered, before (`SCHEDULER_OFF_HELP`): This computer's System resource scheduler is off, so a run started here begins at once without waiting its turn, and keeps its id, cancel and peak line.
- Altered, after (`SCHEDULER_OFF_HELP`): This computer's System resource scheduler is off, so a run started here begins at once without waiting for room (unless it waits on a --one-at-a-time name already going), and keeps its id, cancel and peak line.
- Added (bare help): Runs that must not overlap share a name, `--one-at-a-time <name>` before --: one of that name goes at a time on this computer, whichever task each is of, and the others keep their place and reserve nothing.
- Added (`run` description): Runs given the same --one-at-a-time name, by any task, go one at a time on this computer: a waiting one keeps its place, reserves nothing and holds back no run without that name.
- Added (`loadNameWords`): Another run named <name> is going on this computer, and runs of one name go one at a time, whichever task each is of. This run keeps its place, reserves nothing and holds back no other run while it waits; it starts in its usual order once that run ends.
