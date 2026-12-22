# Quitting: what to try on a Mac and on Windows

Linux was tried for real; these two couldn't be. About five minutes each. Use a
build of this version and a project you don't mind.

## Both

1. **Nothing running.** Close the main window. Ikenga ends, with no question.
2. **Something running.** Open a terminal and run `sleep 600` (Windows:
   `timeout /t 600`). Quit from the menu. The question names the terminal. Press
   Return: nothing ends.
3. Close the main window. The same question. Press Escape: nothing ends.
4. **Second window.** Pop a file out to Window 2, edit it and don't save. Close
   the main window. The question names the file. Choose *Save and quit*. Both
   windows close, and the change is in the file.
5. Open Ikenga again. The terminal's tab is there, with a new shell.
6. **Shutdown.** With `sleep 600` running, log out. The computer isn't held up,
   and no question shows.

## Mac

7. With `sleep 600` running, press ⌘Q. The question shows.
8. **A page that hangs.** In Activity Monitor, find the *Ikenga Web Content*
   process, then run `kill -STOP <its pid>` in Terminal. Press ⌘Q. After two
   seconds a system box asks. *Don't quit* leaves everything; press ⌘Q again and
   choose *Quit anyway*: Ikenga ends.
9. **Dock.** With `sleep 600` running, choose Quit in the Dock. The question
   shows and nothing ends. Cancel, then do it again and choose *Quit*: Ikenga
   ends, without a crash report.
10. With nothing running, Dock > Quit ends Ikenga at once.
11. With `sleep 600` running, log out, and then once more with *Restart…*. No
    question shows, and neither is held up.

## Windows

7. **A page that hangs.** In Resource Monitor, suspend the `msedgewebview2.exe`
   processes under Ikenga. Close the main window. After two seconds a system box
   asks. Escape leaves everything. Try again and choose *Quit anyway*.
8. **Update** (needs an older build and a newer release). With `timeout /t 600`
   running, choose *Update now*. It downloads and Ikenga stays open. Choose
   *Restart now*: the question shows. Cancel: nothing ends.
9. Choose *Restart now* and *Restart*. The installer runs and Ikenga comes back
   as the new version.
10. Again with an older build: *Update now*, wait for "is ready", then quit from
    the menu. The installer runs, and Ikenga stays closed.
