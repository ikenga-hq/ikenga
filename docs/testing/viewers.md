# Viewing files: what to try on Windows

Linux was tried for real; Windows couldn't be. About twenty minutes, in a project
with a few files of your own.

## When a file can't be shown

1. **In use.** Open a Word or Excel file in Office, then the same file in Ikenga. If Office
   has locked it, Ikenga says "Another program is using this file". Close it in Office and
   choose "Try again": it opens. If it opens at once, that is fine too: some versions let
   others read.
2. **OneDrive.** In a project folder inside OneDrive, right-click a file in Windows' own
   Explorer and choose "Free up space": it gets the cloud mark. In Ikenga, click it.
   It says "This file isn't on this computer", with its size. The cloud mark is still
   there. "Download and open" opens it, and the mark is gone.
3. **OneDrive, by itself.** Free up space on a few `.html` files of the project, close
   Ikenga and start it again. Look at the project and its Artifacts. The cloud marks are
   all still there: nothing was downloaded. If the project is under git, look at "Changed"
   as well and check the marks once more.
4. **OneDrive, offline.** Pause OneDrive or switch the network off, then choose
   "Download and open" on a file with the cloud mark. It says that it couldn't be
   downloaded, and "Try again" works once you are back. Please write down what it says
   if it is something else.
5. **A drive that is away.** Open a file on a USB stick or a network drive. Take the
   stick out, or disconnect the drive, and open another file from there in Ikenga. It says
   "E:\ isn't connected", not that the file is missing.
6. **Too large.** Open a file of more than 25 MB. It says how large it is and what the
   limit is, and "Open in another app" opens it in its program.
7. **Not text.** Copy a program (`.exe`) to `test.txt` and open it. It says that it doesn't
   look like text.
8. **PowerShell's text.** In Windows PowerShell, `"hello" > out.txt`, then open `out.txt`:
   the word can be read. It can't be edited here, and it says why.

## Markdown

9. **Pictures from the internet.** Open a README with badges. A line says how many pictures
   aren't shown and where they would come from. "Show pictures" shows them. Another file
   asks again.
10. **Pictures and links of the project.** A picture that lies beside the file is shown at
    once. A file name in backquotes opens that file.
11. **It follows.** Open an `.html` page, change it in another program and save. The page in
    Ikenga shows the change.

## Large files

12. **Code.** Open a large code or text file, a megabyte or more (a `package-lock.json` or a
    long log will do). The text is there at once, the colours a moment later, and the
    window answers all the time. Jump to its end with End. Select everything with Ctrl+A
    in the text and copy it into an editor: nothing is missing.
13. **Excel.** Open your largest workbook. While it opens you can go on working in another
    pane.

## Tables

14. **From Excel.** In Excel, save a sheet with some `ü` or `é` in it as "CSV (Comma
    delimited)", not the UTF-8 one, and open it here. The letters are right, and each value is
    in a column of its own, also where your Windows writes `;` between them.
15. **Order.** Press the heading of a column of amounts: once for the smallest first, again for
    the largest. Empty cells are last both times. "Back to the file's order" undoes it. If it
    says that a number could be two, turn it round with the button beside it.
16. **Filter.** Ctrl+F in the table, then a name. Two words find rows that have both.
17. **Copy.** Drag over some cells (or Shift and the arrows), Ctrl+C, and paste into Excel:
    each value is in its own cell.
18. **Unchanged.** After all that, the file's date and size in Explorer are what they were.

## PDF

19. **A long one.** Open your longest PDF. All pages are in one scroll. Type a page number and
    press Enter. Change the size with + and −: you stay at the same place.
20. **Find.** Ctrl+F in the PDF, then a word that is on a late page. It counts while it looks,
    and Stop ends it. Enter goes to the next one, Shift+Enter back.
21. **A locked one.** Save a PDF with a password (Word: Save as, PDF, Options, Encrypt). It asks
    in its place, says when the word is wrong, and asks again the next time you open it.
22. **A scan.** Open a scanned document. The pages show; searching says that they are pictures.

## JSON, pictures and Word

23. **JSON.** Edit a `.json` file, take out a comma at the end of a line and save. It isn't saved, and
    it says which line needs the comma. "Go to line" goes there. Put it back: it saves.
24. **A Windows path in JSON.** Write `"C:\Work"` as a value and save: it says that JSON needs two backslashes there.
25. **Settings.** Edit a `tsconfig.json` with a comment in it and save: that works.
26. **A picture.** Open a large photo: all of it shows. Ctrl and the wheel make it larger where the
    pointer is, and Ikenga itself keeps its size. Drag it to each corner. A double click shows all of it again.
27. **Word.** Open a document with a table of contents and press an entry: it goes to that heading.
