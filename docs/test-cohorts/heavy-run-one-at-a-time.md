# Heavy runs that go one at a time

`src/core/placed/loadOneAtATime.integration.test.ts` runs real native wrappers,
their command processes and process groups through the task channel on the line's two-second cadence,
in a budget of 35 s a case (Linux slowest case 4.6 s).
Its cases cover three runs sharing a name serialized in order beside an unnamed run,
refused invalid names,
a listed own-place command's note,
freeing the name on cancel and `SIGKILL` crash,
and keeping or freeing a holder's name across an app restart.
