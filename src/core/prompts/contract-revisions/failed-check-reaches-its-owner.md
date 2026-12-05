# A failed check's log reaches its own crewmate, and a main break reaches the first mate once

The captain asked that the first red check's log be read once, its failing test files and first error lines sent to the change's own crewmate on the same tick, a test red on two open pull requests or on main's newest run called a main break and routed to one fix task without counting against those changes, and a test that fails twice on one change stop that change's loop with one note to the captain (SCR-446's plan, part failure-to-owner).

What the host now tells:

- The crewmate's first-failure and checks-finished wakes carry a "From the failed job logs" block: each red check, its failing test files and the first error lines. When the host also found a main break or a repeat, the same wake says so, in the crewmate's words: not its change's failure, do not fix it on its branch, baseline-blocked with the fix task as `dependencyTask`; or push no more fixes and put one note card to the captain.
- A new `main-break` wake goes to each other affected crewmate once.
- A new `main-break` wake goes to the first mate, once per project, set of tests and set of changes: start one task to fix it on the default branch, search the tasks first, and tell each crewmate above the task's key.

Homes: all three are wake text (`deliveryWakes.ts`); no core, tool description or parameter changes. The first mate's fixed context does not grow.
The host holds only typed facts: a test file named in the logs of two open changes or of main's newest run, and a test file red on two versions of one change. Whether the break is real, which task fixes it, and what the captain's note says remain the agents' judgments.
