# Replay for Claude in WSL

Automated tests use a stand-in for WSL. These steps need a Windows computer with WSL and Claude Code in it.

## Before you start

- Settings › Terminal, "Agents run in Windows or WSL": WSL, in your distribution.
- Terminals that were open before the update don't count. Close them and open new ones.

## A session that runs

1. Open a Claude terminal and ask for something small: "Make a file hello.txt and show it with cat."
2. Press the clock at the top right of the pane ("Replay").
   - The steps are there: "You", "Wrote hello.txt", the command, "Finished". The header says "Running".
3. Pick "Wrote hello.txt". The new lines are on the right.
4. Go back to "Terminal", ask for one more thing, and open Replay again. The new steps are at the end.
5. Leave Replay open while Claude works. New steps come within a few seconds, and what you read stays where it is.

If it says "Nothing yet" although Claude has answered, Ikenga didn't hear from the session. In WSL, try:

```sh
/mnt/c/Windows/System32/curl.exe --version
```

If that isn't found or can't be run, starting Windows programs from WSL is turned off (`/etc/wsl.conf`, `[interop]`). Replay needs it.

## `/clear`, and going on

1. Type `/clear` in the terminal and ask something. Replay shows only the new session.
2. Type `/exit`. Replay says "Ended" and still has all steps.

## WSL asleep

1. End the Claude terminal and close every other WSL window.
2. In PowerShell: `wsl --shutdown`, then `wsl --list --running`. It lists nothing.
3. Start Ikenga again and click through its tabs, without opening Replay. Wait a minute, then run `wsl --list --running` again.
   - Your distribution should still not be there. If it is, note what you clicked: other parts of Ikenga can start WSL too, and that isn't Replay's doing.
4. Open Replay in the ended session.
   - "Starting WSL…", and after some seconds the steps. Note how long it took.
5. Close Replay and wait a few minutes. WSL goes back to sleep if nothing else uses it.

## A long session

Open Replay for the longest session you have. Note roughly how long it takes until "Reading the record" is gone, and whether the window stays quick meanwhile. The size of the record:

```sh
ls -lhS ~/.claude/projects/*/*.jsonl | head -3
```

## Claude only in WSL, terminal set to Windows

Only if Claude isn't installed on Windows itself:

1. Settings › Terminal, "Agents run in Windows or WSL": Windows.
2. Open a Claude terminal. It goes to WSL by itself. Ask something.
3. Replay shows the steps, as above.
