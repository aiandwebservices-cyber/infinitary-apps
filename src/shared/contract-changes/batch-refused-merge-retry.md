A held batch's `hold` adds the optional `checksRead`: the checks of the held version as read when the host refused its merge.
It also adds the optional `rechecked`: whether a later reading of that version differed, which lets the home send the merge once more.
An older side ignores both and shows the hold as before, waiting for Try again.
