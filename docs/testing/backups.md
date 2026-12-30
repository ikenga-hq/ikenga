# Backups: what to try on Windows

Linux was tried for real; Windows couldn't be. About ten minutes.

**First, make a backup before you try anything:** Settings, Storage and backup, *Back up now*. Put
it on another disk or in a folder outside Ikenga. Everything below can be undone with it.

## On one computer

1. **Back up.** Note what you see now: the look, your name, the shell in Settings, Terminal, and
   which projects are listed. Then *Back up now*, with a passphrase.
2. **Change things.** Switch between dark and light, change your name, take a project off the list.
3. **Restore.** *Restore…*, choose the backup. *What comes back* names exactly what you changed.
   There is nothing about another home folder. Go on, *Restore and replace*, *Restart to finish*.
4. Ikenga opens as in step 1: look, name and projects. Your shell is the one you had.
5. **Going back.** The list of backups has a new one, "made before a restore". Restore that one:
   things are as after step 2.
6. **Today's settings are kept.** In `C:\Users\<you>\.ikenga` there is a file
   `settings.before-restore-…json` for each restore.
7. **Without the settings.** Restore again and switch *Bring back the settings* off. The projects
   come back; look and name stay.
8. **A wrong passphrase.** It says it didn't work and that nothing was changed. That is true:
   close the window, restart Ikenga, and all is as before.

## From another user or computer

9. Make a backup under another Windows user, or on another computer. Put the file where you can
   reach it, and restore it: *Choose a file…*.
10. *Use your home folder here* is on, and names both folders. After the restart, projects that
    lie in your home folder open. One that isn't on this computer says so.
11. If the other one used a shell or a WSL distribution that you don't have, it stands under *Not on
    this computer*, and your own choice is still set afterwards.
12. **An older backup** (made before this version): the settings are offered, but switched off.

## Your own shortcuts and actions

13. In Settings, Keys and actions, make an action that runs a command (say `echo hi`, called "Hello")
    and give it a key. Change the key of something of Ikenga's too. *Back up now* says that a password
    in a command can be read in the file.
14. Delete the action and both keys, then restore. *Bring back your shortcuts* is on and names the
    key of Ikenga's. *Bring back actions that run something* is **off** and shows "Hello" with its
    command and its key. Restore without switching it on: Ikenga's key is back, "Hello" isn't, and
    its key does nothing.
15. Restore once more, with it on: "Hello" is back, and its key runs it.
16. Make another action called "Hello" with another command and restore again: it says *Changed* and
    shows both commands. Leave it off: yours stays.
17. Make a new action and a key for it that no backup knows, then restore: both are still there. In
    `C:\Users\<you>\.ikenga` there are `actions.before-restore-…json` and
    `keybindings.before-restore-…json`.

If Ikenga says "The backup wasn’t restored" under *Needs you*, all is as it was; note the reason in
brackets. If something is missing after a restore, note what, and keep `ikenga.db.before-restore` from
`C:\Users\<you>\AppData\Roaming\app.ikenga`. It is the database of before, exactly as it was. The
next restore replaces it.
