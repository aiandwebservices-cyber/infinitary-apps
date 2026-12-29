A waiting run in a computer's load line gains the optional `waitingFor`: the id of the run it waits on under `--one-at-a-time`, either the going run of that name or the first waiting run in line when none of that name is going.
A home or view without this change reads past it and counts every waiting run as waiting for room, as before.
A computer without this change sends no `waitingFor`, so its home counts every waiting run there as waiting for room, as before.
