A waiting run in a computer's load line gains the optional `waitingFor`: the id of the run it waits on under `--one-at-a-time`, either the going run of that name or the first waiting run in line when none of that name is going.
A waiting run whose uncollected admission lapsed gains the optional `lapsed: true`, distinguishing it from a run waiting because resource readings are unavailable.
A home or view without this change reads past both fields and counts every waiting run as waiting for room, as before.
A computer without this change sends neither field, so its home counts every waiting run there as waiting for room, as before.
