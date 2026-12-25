# Links that leave Ikenga, on Windows

Ikenga's windows show Ikenga. A web address opens in the browser, whichever way it is
pressed. The systems differ in what they tell an app about this, so it is tried on each
before a release. On Windows:

1. **Help.** ≡, Help, Docs: the browser opens. Ikenga stays as it is.
2. **A terminal.** Type `echo https://example.com` and click the address: the browser
   opens.
3. **Markdown.** Make a file `links.md` with `[a link](https://example.com)` in it and open it
   in Ikenga. Press the link, then with Ctrl held down, then with the middle button: the browser
   opens each time, and Ikenga stays.
4. **A PDF** with a web link in it (most invoices have one). Press the link: Ikenga's window
   never shows the web page.
5. **A second window.** Pane menu (⋯), Move to a new window. Press the PDF's link there as well.
6. **What is inside still works.** Open an HTML file with a link in it: the link opens inside
   that pane, as before. Open a package with a page of its own (Ngwa), and one that shows a
   website, such as the browser package: both load and can be used.
7. **Signing in and starting again.** Close Ikenga and open it: it starts as always. Press
   F5 or Ctrl+R, if you use them: the window comes back.
8. **Dropping.** Drag a link from the browser onto Ikenga, away from any text field: nothing
   happens.
9. **Saving.** Save something from Ikenga to a file: a backup in Settings, or an exported file.
   The file is there, and Ikenga stays.
10. **Restart and update.** Let Ikenga restart from Settings, and update itself when there is a new
    version. It comes back, and works.
11. **Two at once.** Start something else on Ikenga's port, in PowerShell:
    `python -m http.server 47821 --bind 127.0.0.1` (or keep an older Ikenga open), then start
    Ikenga. It takes another port and works: the file tree fills, a terminal answers, and a pane
    can be moved to a new window.
12. **Pages inside Ikenga.** Open `docs/testing/frame-check/page/frame-check.html` in Ikenga (type
    its whole path into a pane's address bar) and wait ten seconds. It says "Good: refused". If it says "Not
    good", or Ikenga's window becomes small by itself, copy its lines and stop there.
13. **The same as a package**, if you have the `ikenga` command. Copy the folder `frame-check`. In
    the copy, give the folder `page` the name `dist`, which is where a package keeps its pages. Run
    `ikenga dev` with the path of the copy, type `/pkg/com.example.frame-check` into a pane's address
    bar, and look for the same answer. Ctrl+C in the terminal removes the package again.

If Ikenga's window ever shows a web page, note what you pressed and the web address.
