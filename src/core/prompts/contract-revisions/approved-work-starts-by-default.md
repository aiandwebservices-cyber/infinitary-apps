# Approved work starts by default

The captain asked that everything start at once, so the most work runs in parallel.

- `create_task`'s `start_policy` now defaults to `when-ready` (home: that parameter's description). `on-request` is a hold: the captain's file-for-later, or a parent whose children do its work. Omitting `start_policy` counts as when-ready, so `blocked_by` must be declared (`[]` for none) unless `start_policy` is `on-request` or `captain_stop` is set.
- A crewmate's `file_followup` starts by itself when there is room, whatever it is; its `kind` is gone (home: that tool's description). An open task with the same title in the project is returned instead of filing a second.
- The report wake no longer says a filed follow-up "waits on request": it says each "starts when it has room" (home: the report wake).

Not changed: a plan's parts were already queued on approval, and a captain gate, an explicit `on-request` or the captain's Build row click still hold.
