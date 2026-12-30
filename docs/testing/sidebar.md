# The Project sidebar: what to try on Windows

Linux was tried for real; Windows couldn't be. About half an hour, in a project
with git and a few folders.

## Files and search

1. **Find by name.** Type part of a file's name in "Find in this project". The
   file is listed with its folder. Press the down arrow, then Return: it opens.
2. **It shows in the tree.** Press Escape. The folder of that file is open in Files,
   and the file is marked.
3. **In one folder.** Right-click a folder, "Find in this folder". The box says
   which folder. "Whole project" goes back.
4. **Inside files.** Type a word that is in a file and choose "Inside files". Lines
   are listed by file. A click opens the file at that line.
5. **A file in use.** Open a `.csv` file of the project in Excel, which locks it, and
   search for a word in it. The search works, and says that a file couldn't be
   read.
6. **OneDrive**, if the project is in it: a file with the cloud mark (not on this
   computer) isn't downloaded by the search. It counts as one that couldn't be read.
7. **New file.** Right-click a file in a folder, "New file". It is made in that
   folder.
8. **Edited and new**, with the git package installed: change a file and make another.
   They say "edited" and "new". Without the package nothing is shown, and there is
   no message about git.
9. **A slow drive**, if there is one: open a project on a network drive and search
   inside files. After about 5 seconds it says that it stopped.
10. **Rename and move** a file from its menu. It shows under its new name at once.
11. **More than 500 files.** Open a folder with more than 500 files in it. The first
    500 are listed, then "Show 500 more" with the numbers. Press Return on it: more
    are added, and the first new one is marked.
12. **A drive that is unplugged.** Add a folder on a USB drive to the project in
    Settings, Projects, and open two folders on it, one in the other. Take the drive
    out and press "Reload" beside the drive's folder. It says that it couldn't be
    read. Plug it in and press "Try again": both folders are still open.
13. **A link that leads nowhere.** In a Command Prompt opened as administrator, in the
    project's folder: `mklink old.txt gone.txt`. The file `old.txt` is listed as
    "broken link". A click says that what it leads to isn't there. Rename it, then
    delete it: the link itself changes, and then goes.

14. **Links that work.** Only in a folder made for this. In a Command Prompt opened as
    administrator:

    ```
    mkdir %USERPROFILE%\ikenga-links\real
    cd /d %USERPROFILE%\ikenga-links
    echo keep > real\keep.txt
    mklink /J junction real
    mklink /D folder-link real
    mklink file-link.txt real\keep.txt
    ```

    Open `ikenga-links` as a project. Rename each of the three links: it has the new
    name, and `real` and `keep.txt` keep theirs. Drag one into another folder: the link
    moves. "Move to trash" is off for all three, and says to delete the link in File
    Explorer. Nothing in `real` may ever change. If it does, stop and say so.

## The top and the order

15. **The top.** The search box is first, with two buttons beside it: which sections to
    show, and close them all. The project is changed in the title row, or with
    Ctrl+P.
16. **Your order.** The sections stand as before the update, also if you never moved
    one. "Ngwa · project" is now called "Equipment".

## Sessions

17. **The order.** Have a few sessions. What needs you is first, then what failed, what
    is working, what is ready, shells, and what is over. More than three that are
    over: the older ones are behind "earlier".
18. **It holds still.** Keep the pointer on the list while an agent finishes. Its word
    changes, and no row moves. Take the pointer away: a second later the list is
    in order.
19. **Bring them back.** In Settings, Terminal, switch off "Open terminals again after a
    restart".
    Start two Claude terminals, say something to one, quit Ikenga and start it. It
    says that 2 sessions didn't come back, and that they work without asking. Press
    "Bring them back": they start one after the other, and the one you spoke with
    goes on where it was.
20. **The shield.** A Claude terminal that Ikenga started has a small shield. Point at
    it: "Runs everything without asking". Type `claude` in a plain shell: that one has
    none.

21. **Asks first.** In Settings, Engines, under "How Claude Code starts", set "Claude
    terminals" to "As Claude is set up". Start a Claude terminal: it has no shield. Say "make a file called try.txt": Claude asks in the
    terminal, and Ikenga says "needs you" in the sessions list and in the title row. Answer
    in the terminal: both are gone. A Claude terminal that ran before still has its shield.
22. **A question for us: WSL.** Only if your agents run in WSL. Do the same as in 21 there.
    Does Ikenga say "needs you"? We don't know. If it doesn't, Claude waits in the terminal
    and nothing else says so. Please write down which it is.

First run can only be tried on a new install or a new Windows account: press "Look
around first" as soon as the page is there. Ikenga opens and doesn't come back to that
page, and the sections are in the new order, with Sessions after Files.
