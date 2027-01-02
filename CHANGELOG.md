# ikenga-desktop

## 0.47.1

### Patch Changes

- 182c413: The libraries that clean Word previews and check settings are up to date, with fixes from their makers.
- 8600278: The libraries behind backups and encrypted connections are up to date, with fixes from their makers.

## 0.47.0

### Minor Changes

- 31156b7: Choose how long Claude or Codex thinks in a conversation. The menu with the model and the mode now has the effort too, for a new conversation and for one that is running. "Default" follows your settings. Each engine keeps its own, and the menu shows only what the engine you are using can do, so OpenCode has no effort there yet.
- 49e4389: `/remote-control` and `/chrome` work in a conversation with Claude. They used to answer that they aren't available in this environment. `/remote-control` shows a link for going on from claude.ai or the Claude app, and stays on until you turn it off. `/chrome` lets Claude use your browser, and says what is missing if it can't. If you set Claude in Chrome to be enabled by default, conversations follow that too. Both need Claude Code to be signed in with a claude.ai plan.
- 017ebce: Type `/` at the start of a message to Claude to see its commands, your skills among them, with what each does. Type on to find one, and press Enter to choose it.

## 0.46.0

### Minor Changes

- 5f58e6a: Conversations with Claude answer sooner. Claude now starts when you open a conversation, or as soon as you write the first message of a new one, instead of only after you send it. Before, the first answer waited for Claude and its tools to start, and so did the first one after a break of ten minutes.

### Patch Changes

- bd21235: `ikenga-server` gives up its lock on a data folder at once when it stops, also while it is starting another program.
- bd21235: Claude in a terminal reaches Ikenga when your computer has a proxy set for command-line programs. Until now it asked the proxy, so its cost, steps and requests were missing, and Claude showed "hook failed, exited with code 7" at every step.

  When Claude can't reach Ikenga for another reason, it no longer shows that at each step. The line above the terminal says it instead, after a minute.
- 88da2db: HTML files look as they do in a browser. Ikenga's own colours and dark mode were put over them, which could change their colours and spacing or make text unreadable. Pages made for Ikenga still follow its looks. On Windows, a page also finds its stylesheets and pictures in a neighbouring folder of the project.

## 0.45.0

### Minor Changes

- d348f13: Settings has a new page, Access. It shows which services have a saved key, which AI accounts are signed in, and what each of your agents and packages can use. Pick any of them to see why: which key, where it is kept, how it reaches them and when it was last used. The page only shows. Services, Secrets and Engines still change things.

  The audit log now records when a saved key is used, saved or removed in the desktop app: the key's name, and which package or site it was for. It never holds the key itself, or any part of it. Uses close together are one entry. "Saved keys only" under "What happened" shows just these.

  Services also lists GitHub, Linear, OpenRouter and AI/ML API, and knows the other names that teams save a GitHub or Linear key under.

  In a browser connected to one person's own computer, Access isn't here yet. The log can't say yet which agent asked for a key, only that a program on your computer did.
- f080949: Open an agent or a service under Settings, Access to see everything about that one.
  - An agent's page shows whose it is, what it can do on GitHub, which shared AI keys it may use, the keys set for its person, what it spent and its limit. The owner changes these there.
  - On a server with accounts, one button stops all of an agent's access. It can't start a conversation or a terminal, go to GitHub through Ikenga, or use a shared key until it is allowed again. What it was given is kept. Work that is already running on its person's own sign-in isn't cut off.
  - People can stop their own agents, and the owner anyone's. What the owner stopped, only the owner allows again. Both are in the audit log.
  - A service's page shows its keys, the key that is shared for it, and who can use them.
  - On your own computer an agent runs as you, and its page says what that means.
- 679f4da: The Access page now also works on a server with accounts. An administrator sees which keys are set for everyone and which are set for one person, everyone's agents under their names, and what each of them can use. Anyone else sees their own part. Pick any of them to see why: where the key is set, how it reaches them and when the server last gave it out.

  The page never lists the keys that other people saved for themselves, and says so. It tells you when someone's Ikenga has to restart before it runs with changed keys. Opening it starts nobody's Ikenga. Someone's agents show from the last time their Ikenga ran, with how long ago that was.

  The server's audit log now records when a person's Ikenga starts with a key that is set for them, once a day for each key, and when a key is set or taken away: the key's name, never its value.
- 01412d6: On a server with accounts, its owner can now end somebody's access from Settings › People, and bring them back.
  - Before anything happens, Ikenga says what will: they are signed out everywhere, everything running for them stops, their scheduled agents are switched off, what others shared with them ends, their invites are cancelled, their outside links are paused, and nothing more can be spent for them.
  - The keys they saved and their AI sign-ins are removed from the server, so nobody inherits them. Keys that everyone uses stay, and so do their projects, conversations and files.
  - The people they shared projects with can still read those projects. Nobody can change anything or run agents there while the access is off, and the project says so.
  - If a part of it couldn't be done, Ikenga says which part and can try again.
  - Whoever brings them back sets a new password for them; the old one no longer works. They pair their devices again. Scheduled agents stay off until somebody turns them on, outside links stay paused, and what others shared with them needs a new invite.
  - Nobody can end their own access, and agents and packages can't end anybody's or bring anybody back. All of it is in the audit log.
- 2c63de9: On a server with accounts, the owner can connect GitHub once and choose which people and agents may use it, in Settings › Access.
  - The owner pastes one GitHub token. Ikenga checks it, keeps it encrypted on the server, and adds it to a request only as the request leaves for GitHub. No person and no agent gets to see it.
  - Everybody else starts with nothing. The owner gives a person or an agent one of three levels: look, use but ask first, or use. It counts in the projects they choose, or in all of them, with an end date if they want one.
  - An agent never has more than the person it works for.
  - When something has to be asked first, like merging a pull request, it waits. The exact request shows under Needs you, on a phone too, with "Allow once", "Deny", and "Always for this project". Only a person can answer.
  - Somebody without access can ask for it. Only an owner can give it, and can change what was asked for first.
  - Deleting for good doesn't ask unless the owner turns that on for a person or an agent.
  - Ending access, disconnecting GitHub and ending somebody's access to the server take effect at once, also in what is running.
  - Agents reach it through two settings in their environment, `IKENGA_GITHUB_URL` and `IKENGA_GITHUB_TOKEN`. Pushing and cloning with git, and the `gh` command, don't go through it yet.
  - Who was given what, and every answer, is in the audit log.
- 769cc47: The projects of somebody whose access to a server has ended can now go to a new owner, from their page in Settings › People.
  - For each project the owner of the server chooses one new owner: themselves, somebody who works in it already, or anybody else with access. Before that, the page shows how big it is, and which files may hold keys, by name only.
  - Somebody else is asked first, on their own People page and with a notice. Nothing is copied until they say yes. If they say no, the page says so.
  - The new owner gets a copy of every file, hidden ones and Git history too, with the project's conversations. Claude conversations can go on; those of other engines can be read. Every file is compared before anything changes hands, and if one differs nothing does.
  - Whoever worked in the project keeps the access they had, and links into it lead to the new place.
  - The original stays where it was, closed and unchanged. A project can also stay without a new owner.
  - Files that may hold a key join the list of keys to replace. Scheduled agents, costs and Claude's own notes about the project stay behind.
  - Only a person can press these buttons. Each offer and answer is in the audit log.
- daa71b8: You can set how Claude Code starts. In Settings, Engines, "How Claude Code starts" has the model, the effort, and the mode of new conversations and of Claude terminals.
  - They count for what you start from then on. In a conversation you can still choose differently.
  - "Skip all permissions" can be the usual for new conversations too. Ikenga asks before it saves that, and says so each time before you press Start. A linked phone can't turn it on, and conversations started there ask first.
  - "Claude terminals" moved here from Settings, Terminal, and can now also start in a mode of your choice.
- 3d1d767: When somebody's access to a server has ended, Settings › People now keeps a list of what is left for its owner to do.
  - It says what Ikenga did: signed them out, stopped their work, removed their keys and AI sign-ins, switched off their scheduled agents and paused their outside links.
  - It names the keys that were set for everyone or for their account, AI keys first, so that each one can be replaced or ended where it came from. It shows names only, never a key.
  - It lists the places Ikenga can't reach: GitHub, Claude, OpenAI and OpenRouter, and any place the owner adds. A place that is added is on the next list too.
  - The owner answers each one, in any order and over as many days as it takes, and can take an answer back. Each answer is in the audit log. Agents and packages can't answer.
  - Bringing the person back removes the list.
- b0b6989: What somebody whose access has ended still has on a server is kept for 30 days. Then Ikenga asks the owner of the server what to do with it, on that person's page in Settings › People.
  - The page shows how much there is: in their projects, outside any project, and in the conversations and settings that Ikenga keeps for them. Sizes and numbers of files only, never what the files are.
  - The owner chooses how long it is kept: 30 days, 90 days, or until they decide. On the day itself they get a notice, once, and it is one more thing on their list.
  - Ikenga deletes nothing by itself. Before the first 30 days are over nothing can be deleted, and after that only once every project has a new owner or was kept closed on purpose.
  - Deleting is for good. It takes the originals of projects that were handed over, but never a new owner's copy, and never a project folder somewhere else on the server. Whoever could still read a kept project no longer can.
  - If deleting is interrupted, it goes on when the server starts again, and the page says what is in the way.
  - Somebody who comes back after it starts with an empty account.
  - Only a person can press these buttons. Each choice is in the audit log.
- 262b715: "Past sessions" lists every session Claude keeps a record of on this computer, also those you began outside Ikenga, and Ikenga's own conversations with Claude, OpenCode and Codex. It's the last row of Sessions in the sidebar, and in Ctrl+K. Look through one project or all of them, and find a session by its name or folder.

  Pick one to see in Replay what was done. "Resume" opens Claude in a new terminal in the same folder, with the conversation as it was. If the session is open already, you go to its tab. If it may still be open in another program, Ikenga asks first.

  On Windows, sessions in WSL are in the list as well. Ikenga looks for them only in distributions that are running. "Look in WSL too" starts the others.

  Claude still deletes its records after 30 days, unless you changed that. Nobody you share a project with can see this list.
- db11b13: Replay shows what another agent did that Claude had at work. Pick the step where it was started, then "What it did, step by step". It works for an agent inside an agent too, and "Back" returns to the step you came from. In conversations this also works with OpenCode.

  Where nothing of the agent was kept, Replay says so.
- db11b13: Replay does more with the files a session worked on. Under a step that read or changed a file, "Open the file" shows it beside Replay. Under a step that changed one, "Compare with now" shows what is different on disk since then. Files of a session in WSL open too.

  Nothing is looked up before you press one of these. Only files in the session's folder or in one of your projects can be opened.
- db11b13: Replay has a summary: how long a session took, what it cost, which model worked, the files it changed, what it asked for and the last tools it used. An ended session opens on it. Pick a file there to see only the steps about it.

  The cost of a Claude session in a terminal comes from Claude's own record, where newer versions note it, and Ikenga now keeps the last figure itself too, for 30 days. If neither has it, it says "Not known". The figures aren't in backups, and people you share a project with can't see them.
- e128cd5: Share one Claude key with everyone on a server with accounts. Settings has a new page, AI accounts.
  - The owner pastes a key from the Claude Console once. It is tested right away, and only its last 4 characters are shown after that. A token from a Claude subscription is refused before anything is sent, with what to do instead.
  - It can be for everyone and their agents, also people who join later, or for chosen people and agents.
  - It needs a monthly limit before it is shared with everyone. At a limit, conversations and terminals on the shared key stop, and the owner is asked. An answer that is already running finishes, so the total can end a little over.
  - Everyone can use their own Claude sign-in instead. Each person chooses what new work starts with, and can choose again when they start a conversation or a Claude terminal. A conversation says which one it runs on.
  - The owner can replace the key, rename it, change who can use it, or stop sharing it. Nothing moves from one account to another by itself.
  - Changes to the shared key are in the audit log.
- cf9e671: Share an OpenAI or an OpenRouter key with everyone too, on a server with accounts. Codex runs on the OpenAI key, and OpenCode on the OpenRouter key.
  - Each key has its own name, its own people and agents, and its own place under Settings, AI accounts. The monthly limits count what is spent on all of them together.
  - At a limit, Codex and OpenCode conversations and terminals on a shared key stop, as Claude's do, and the owner is asked. An answer that is already running finishes.
  - Costs are worked out from OpenAI's list prices. OpenRouter says what each answer cost.
  - What a ChatGPT sign-in leaves behind is refused before anything is sent, and so is a key for another service.
  - Everyone can use their own Codex or OpenCode sign-in instead, and sign in from the same page. Each person chooses what new work starts with, for each of the three.
- b336f60: See what AI use costs, and set monthly limits so a bill can't surprise you. Settings has a new page, Spending.
  - It shows what each person and each agent spent this month and in earlier months, by provider. Costs come from conversations, one-off runs and Claude terminals, and stay after a restart. A cost that isn't known is shown as not known.
  - The owner can set one limit for everybody, one for every agent, or a different one for anybody. Nothing is limited until a limit is set.
  - At 80% of a limit, the owner and the person get a notification.
  - At the limit, a conversation with Claude, Codex or OpenCode starts nothing new, and neither does a run in the background. Its waiting messages stay where they are, and it says why. The owner gets a request under Needs you, on Home, on the phone and on the Spending page: allow more this month, or keep it stopped.
  - What you spend with your own Claude sign-in is shown only to you and counts towards no limit. A ChatGPT plan of your own counts towards no limit either.
  - Codex doesn't say what it costs. Where a limit is set, the conversation says once that this isn't counted.
  - Terminals only get the warning for now.
  - Going on with another tool in the same conversation keeps what was spent before, under the same person and agent. A message that waits at the limit still waits after the switch.
- 67df473: Continue a conversation with another engine. The model menu now also lists the models of Claude, Codex and OpenCode, and the one you choose is told what was said so far with your next message.

## 0.44.0

### Minor Changes

- 0ad9487: Replay now works for Ikenga's own conversations too, with Claude, OpenCode and Codex. "Replay" is at the top of a conversation, and also in its tab while conversations are switched off.

  It shows who allowed or refused each command and change, on which device and when. Where nobody was asked, it says so, and if "Skip all permissions" or another mode was on. A stretch in a terminal is one step with its times: what was said there isn't saved in Ikenga.

  Only you can replay your conversations. People you share a project with can still read them, as before.

## 0.43.0

### Minor Changes

- 1272e12: See what Claude did in a session, step by step. A Claude terminal has a "Replay" button, while it runs and after it ended. On the left are the steps with their times: what you wrote, files read and edited, commands and whether they worked. Pick one to see it in full, with the changed lines or what a command printed. You can show only changes, commands or what failed, and find any word in the session.

  Replay only reads the record Claude Code keeps on your computer. It runs nothing again, and people you share a project with can't see it. Claude Code deletes these records after 30 days unless you changed that, and then Replay says so.

  On Windows this works for Claude in WSL too. Ikenga reads the record inside WSL only when you open Replay for such a session, so nothing else wakes WSL. Sessions in WSL that began before this version can't be shown.

## 0.42.0

### Minor Changes

- b91c7c6: A backup now has your own shortcuts and actions in it. When you restore, the window lists which keys change. Every action that runs something, and isn't here in the same form, is shown with its whole command and comes back only if you switch that on. Shortcuts and actions that the backup doesn't know stay, and today's files are kept beside the new ones.

  An older Ikenga can't restore a backup that has your own shortcuts or actions in it. If you have none, nothing changes.

  A restore now also puts your settings in together with everything else, or leaves all of it as it was. If it was cut short in the middle, the next start finishes it or takes it back, and the settings of before are always kept.

## 0.41.0

### Minor Changes

- 2cca33a: On Windows, you can now commit in the Changes tab, undo the last commit, and start tracking a folder with git. Your project's hooks run as in a terminal, and stopping a commit ends all they started. If your commits are signed with an ssh key that has a passphrase, you are asked for it in a window.

  On every system, a commit that an ssh key couldn't sign now says so, and what to do.
- 2cca33a: On Windows, changes can now be staged, reverted and undone in the Changes tab, and an earlier version of a file can be put back. Before a revert, a full copy of each file is kept. A file that is open in another program is named, and nothing is changed until it is closed there. If Ikenga or the computer stops in the middle of a revert, Changes offers to put the files back.

### Patch Changes

- 2cca33a: When git left a lock file behind, Changes said that someone else had committed at the same moment. It now names the file and says when it can be deleted.

  While a commit runs and nothing is printed for a while, Changes says that a program may be asking something in a window of its own. It also says beforehand when a project has hooks that run at a commit.

## 0.40.0

### Minor Changes

- ae644bf: On Windows, Ikenga now shows what changed in a project: the Changes tab with every changed line and who changed it, the marks in Files, the branch in the title row, and a file's earlier versions. Staging, committing, reverting and restoring a version come later; until then, use git in a terminal for those. Projects in a network folder or in WSL can't be read yet.

  On every system, Changes no longer shows an error, or every file as new, when git tidies up its own files at that moment.

### Patch Changes

- 446e60c: On Windows, Ikenga no longer follows a link in a project to another computer by itself. The link is listed as a link; opened, it says where it leads. To work there, add that folder as a project. A project that is itself in a network folder works as before.
- ecbec92: A terminal that says it has moved to a folder on another computer isn't followed there: names in it aren't looked up, and the tab starts again in the last folder on this one. A terminal that was started in a network folder works there as before.

## 0.39.0

### Minor Changes

- 4d7ca8c: Restoring a backup brings your settings back. Before anything is replaced, Ikenga shows what would change, first of all where it would be less careful than now, and you can leave the settings out. What isn't on this computer, such as a shell or a WSL distribution, isn't taken over. Older backups offer what they remember of the settings.

  Every backup now works on another computer; there is no switch for it any more. A restore first makes a backup of what is here, so you can go back.

### Patch Changes

- 4d7ca8c: On Windows, installing several skills or agents at the same moment no longer makes one of them fail.
- 4d7ca8c: Restoring a backup goes in whole or not at all, on the desktop and on a server, whenever it is interrupted: the next start finishes it or brings back what was there. On a server, what sessions write while a restore is under way isn't lost when the restore fails. The database from before is kept as `ikenga.db.before-restore`.

## 0.38.1

### Patch Changes

- 670e99e: A backup made for another computer finds its folders again there: projects, conversations, terminals, open panes, pins, installed packages and recent files, on Windows as well and from one system to another. Such backups that you already have are put right when you restore them. What lies outside your home folder stays as it is, and Ikenga tells you. Every backup also works when the folder it is in has a `#`, `%` or `?` in its name.
- cf8c13b: On Windows, Ikenga no longer looks for a project's git folder, or for the programs a project's hooks name, on another computer.
- 670e99e: Installing a skill or agent from a git address no longer waits for ever when git asks for a sign-in: it stops after a while and says what to do.
- 670e99e: On Windows, connection files that Ikenga left behind after a crash are cleared away at the next start, and a plugin folder with a `;` in its name gives a clear message instead of being passed over.

## 0.38.0

### Minor Changes

- 3a05d67: A file that can't be shown says why, and what you can do: another program is using it, its drive isn't connected, it is damaged, empty, locked with a password or too large, or the server doesn't answer. "Try again" is there where it helps.
  - Files that OneDrive or iCloud keeps online are downloaded only when you say so. Opening a project no longer downloads its pages.
  - Pictures from the internet in a Markdown file are shown only when you ask for them.
  - Settings files with comments are shown as text, and text from Windows PowerShell can be read.
- 3a05d67: JSON says which line is wrong and what it needs, on every system, and long numbers keep every digit. Settings files such as tsconfig.json can be saved with their comments. Pictures fit their pane, grow at the pointer and can be moved to every edge. Links inside a Word document go to their place.
- 3a05d67: Large files open quickly and no longer hold the window: long code and logs, long JSON lists, large tables and workbooks. In Excel files all rows of a sheet can be reached.
- 3a05d67: PDFs: all pages in one scroll, find through the whole document, go to a page by its number, fit to the width, and open files that have a password. Scans in JPEG 2000 show, and a picture or characters that can't be shown rightly are said.
- 3a05d67: Tables (CSV, TSV and Excel): filter the rows, sort by any column, and reach every row and column. Numbers written as 1.234,56 or 1,234.56 sort as numbers, files with semicolons and older Windows text open as they should, and marked cells can be copied into a spreadsheet.

### Patch Changes

- 7a7830e: On Windows, skills and packages that are linked to a folder can be turned off, moved and replaced. Uninstalling a package you linked in from elsewhere never changes its own files.
- 1047961: If Ikenga can't start because its installation is damaged, it says so and what to do.
- 1047961: Before a package is installed, Ikenga says more plainly what its programs can do: they have access to your files, and the folders a package names are only what it says it uses.
- 1047961: Web addresses open in your browser from everywhere in the app: Docs in the Help menu, links in a terminal, and links you press with the middle button.

## 0.37.2

### Patch Changes

- a30ce3c: Links in a PDF open in your browser, and show where they lead first. Links to another page of the document go to that page.

## 0.37.1

### Patch Changes

- a5afac1: Markdown files show a safe set of HTML: what formats text stays, the rest is left out.

## 0.37.0

### Minor Changes

- 9bdf13c: You can choose whether Claude terminals ask first. In Settings, Terminal, "Claude terminals" is "Works without asking", as before, or "Asks first": then Claude asks as your own Claude settings say.
  - It counts for terminals you start from then on, also for those that are started again.
  - The shield in the sessions list says how each one was really started.
- 5cec204: Packages can no longer use the tables Ikenga keeps for itself. They can read the drafts that wait for your approval, and no longer change them.
- 39a8713: The search on top of the Project sidebar also looks inside files: choose "Inside files", and it lists the lines with your text, by file. A click opens the file at that line. When no name matches, it tells you whether a file has it inside.

  It stops after 5 seconds or 1,000 lines and says so, and it says which files it didn't look in: those over 1 MB, those that aren't text and those in use. Git's own folder is never searched. People you share a project with find only what they can open.
- 672e314: One search on top of the Project sidebar finds files and folders by name in all of the project's folders, with the folder each one is in. It replaces the search box in each folder: right-click a folder and choose "Find in this folder" to look only there. It says what it skipped, such as hidden files, and can include them.

  On Windows, the sidebar now also:
  - finds files at all; its search always came back empty
  - shows which files are edited or new, when the git package is installed
  - opens the right folder when you open a file elsewhere, and makes a new file beside another one in that file's folder
- 672e314: The Project sidebar:
  - Typing in the file search works again. A word starting with "a", "f", "s" and some other letters jumped to a section's heading instead.
  - The arrow keys go through files, folders and sessions, not only the headings. Right opens a folder and Left closes it. On Linux and Mac you can also see where you are after a click.
  - Each section has a "⋯" for closing the others, moving it and hiding it. That was only on right-click. What Files shows, such as hidden files, is there too, in place of its own line.
  - A changed file says "edited", "staged", "new" or "conflict", where it had a letter.
  - A long file name is cut in the middle, so you can still tell `round.ts` from `round.test.ts`. The whole name shows when you point at it or reach it with the keyboard.
  - When git can't be read, Files says so. Before, it looked as if nothing had changed. For a repository Ikenga doesn't read at all, it says why.
  - The number of changed files in the status bar counts each file once. A file that was staged and then edited again counted twice.
- bce5e4f: The Project sidebar stays quick with large folders, and clear when the server is out of reach.
  - A folder with more than 500 entries shows the first 500, with "Show 500 more" and "Find in this folder".
  - In a browser, when the server is out of reach, what you opened stays readable, with the time it is from. What needs the server is off and says why. When the server is back, the open folders are read again.
- bce5e4f: The Project sidebar no longer says "nothing here" when it doesn't know.
  - Equipment and Views say when they couldn't be read, with "Try again".
  - A folder that couldn't be read has "Try again" too.
  - A link to something that isn't there is listed as "broken link". The desktop app used to leave it out. There it can be renamed, moved and deleted; the server can't change one, and says so.
  - A project without a folder says so, instead of "No project open".
- 28cfd56: Sessions in the Project sidebar are one list: agents in terminals, conversations and shells together. What needs you comes first, then what failed, what is working and what is ready. Those that are over come last, the older ones behind "12 earlier".
  - The list holds still while you point at it or move in it with the keyboard, and sorts itself a second after.
  - Agents that were running when Ikenga closed and didn't start again are named, with "Bring them back". They start one after the other.
  - A conversation that runs with "Skip all permissions" says so. A Claude terminal that Ikenga started runs everything without asking, and has a shield that says so when you point at it.
  - "Find in this project" finds sessions by name, below the files.
  - A conversation that has moved to a terminal is one row, not two.
- 28cfd56: The top of the Project sidebar is simpler, and new users start with a better order.
  - The second project switcher, at the top of the sidebar, is gone. You switch projects in the title row, or with Ctrl+P (⌘P on a Mac). The buttons to choose and collapse sections are beside the search box.
  - If you are new to Ikenga, the sections start as Files, Sessions, Artifacts, To-dos, Scratchpads, Automations, Equipment, Views. If you have used Ikenga before, your order stays as it is.
  - "Ngwa · project" is now called "Equipment".

### Patch Changes

- 28cfd56: "Look around first" and "Start session" no longer bring you back to the first-run page. This could happen on a new install. Also, a setting or a theme you have just changed no longer jumps back for a moment while an earlier change is still being saved.
- d20350f: Renaming, moving or deleting a link in Files now changes the link itself. Before, the file or folder it leads to was renamed, moved or put in the trash, and the link stayed.
  - This holds for links to files and to folders, for junctions on Windows, and for links that lead nowhere, in the app and on a server.
  - On Windows and on a Mac, a link that works can't be moved to the trash from Ikenga yet, because the system's trash might take what it leads to. Ikenga says so before it does anything.
  - A link that one of your project folders is reached through stays where it is.
- 305fc49: A package's settings no longer include its keys: those are only under Settings, Secrets. In a shared project, a package's settings are the ones it came with.
- 7988da3: The library for encrypted connections (rustls) is up to date, with fixes from its makers.
- 9bdf13c: On a server, Needs you also shows when Claude asks in a terminal and only the terminal can answer, as it does in the desktop app. It leads to that terminal, and goes away once the question is over.
- 305fc49: In a shared project, settings answers hold only the project's.
- bce5e4f: Folders you opened in the sidebar stay open when one can't be read for a moment, for example when the connection drops or a drive is away. Before, that folder and every open folder in it closed for good.

## 0.36.0

### Minor Changes

- a99f89d: Two more modes for conversations. **Auto** lets Claude work without asking, while a second model checks risky steps. **Skip all permissions** runs everything at once, with Claude, OpenCode and Codex: for one conversation, until you turn it off or Ikenga restarts, and it can't be turned on from a linked phone.
- 4a2e4c6: Web pages shown by a package:
  - Choose how long you stay signed in, with the key in the pane's toolbar: "Stay signed in", "Sign out when Ikenga closes" or "Ask each time". The first is how it was, and stays so until you choose another. Signing out also holds if Ikenga crashed: it is done before the page opens again, and if it can't be, the page isn't opened without telling you. On a Mac there is only "Sign out now" for the moment.
  - A page at a package's own address, without anything after it, can be shown.
  - The command palette is no longer hidden behind such a page.
  - Each package keeps its pages' data in a folder that is marked as its own. In rare cases a page asks you to sign in once more after this update.

### Patch Changes

- 9b2bfa9: HTML files without a `<head>`, such as e-mail templates, are shown as a page again. They showed a screen full of code.
- dc12369: `ikenga-server`, stopped at the very moment it had started, shuts down as it should and leaves no `daemon.json` behind.

## 0.35.0

### Minor Changes

- 97a6221: In a shared project, everyone who may change files there can now commit. Their commit carries the name they give it, runs none of the project's own checks and isn't signed; they can undo it while it is the last one made. A commit's checks may now take 30 minutes instead of 10. Saved copies are deleted by themselves after 60 days, and Changes and Settings each have buttons to delete one or all of them sooner.
- 3e58c94: File history, in a file's ⋯ menu, shows its versions: every commit that changed it, also from before it was renamed, and the copies Ikenga saved. For each you see what it changed, and how it compares with what is on disk now. It used to open an empty page.
- a0c559e: When an agent, or anything else, saves a file you are editing, you can keep both versions. Use theirs and keep yours as `round.mine.ts`, or use yours and keep theirs as `round.review.ts`. The copy is written first and never over a file that is there. Ikenga says who saved it when that is recorded, shows the lines that differ, and tells you where the copy is, with a way to show it in Files or move it to the trash. If there are two unsaved versions of one file, from two windows or an earlier run, the older one is now offered instead of being dropped. If Git ignores the file, the copy gets a name that is ignored too, or Ikenga warns you before you make it.
- d895e8f: Signing in, invitations, pairing and shared files have new pages. They look alike, fit a phone, and say what went wrong beside the field it is about.
  - When a session ends, the sign-in page now covers the whole app, for a screen reader and the keyboard too.
  - An invitation page says so when the server can't be reached, and has "Try again".
  - Pairing a browser shows the four words large, and you can stop waiting.
  - When the connection drops, a line says so, counts down to the next try, and has "Try now". It now also shows when no terminal is open.
  - When your access to someone else's project ends, the app covers it and leads back to your own projects.
  - Settings, Profile says who is signed in, and puts each password problem at its field.
  - With the app lock on, a correct access token is no longer refused.
  - Choosing a role that can change files now says what it comes to: the files include scripts that you or your agents run. Roles says it too, where you turn that on.
- 1a6efc9: An address with nothing at it says "No file at this address" or "No page at this address" and lists close matches, so a typing mistake is one click to put right. An address without a leading slash is now looked for in the open project.
- 8ccc0d7: File history can bring a version back. "Restore this version" first saves the file as it is now, refuses if the file changed since you looked, and offers Undo. "Copy to a new file" puts the version beside the file and never writes over anything. Both work for saved copies too, also in a folder without Git.
- 0430f19: A terminal that isn't running says what happened and what you can do. With "Open terminals again after a restart" on (Settings, Terminal; it is on unless you turned it off), terminals and agents still start by themselves after a restart. With it off, an agent now waits for you to choose "Resume" or "Start fresh" instead of starting when you open its tab. One that ended keeps its text, with how and when it ended below it. An agent that isn't installed says so and leads to its setup. A terminal whose folder is gone says which, instead of starting in your home folder. While the connection to another computer is down, a terminal says that this doesn't stop it. On a device that may only look, the terminal says so.
- eac27cd: The studio shows a page with your edits before you save them.
  - What you change under Code or Details is on the page a moment later, and so are edits that are brought back after a restart. The page stays where you had scrolled to.
  - When somebody else saved the page while you were editing, "Show both pages" puts theirs and yours side by side, with what is different in words. You still choose in the same notice.
  - Compare shows a page with the edits you haven't saved, and says so.
  - Unsaved text is only kept in memory for this, for you alone, and goes soon after you close the page. Only who may save the page can see it this way.

### Patch Changes

- 42cac49: A file moves to a new window from its pane's ⋯ menu. The arrow for it used to cover part of the Save button.
- 997fcb8: An open file keeps following changes on disk after a program replaced it, as many agents do. On Linux only the first such change was noticed.
- 43054a8: Which shell a new terminal starts comes only from your own settings, and no longer from a project's settings file.
- 997fcb8: Saving a file never overwrites a change you haven't seen, even one an agent writes at the same moment. Ikenga then asks which version to keep, as before.
- b0a5059: Web pages shown by a package:
  - The session menu can be used again. The page was drawn on top of it, as it was on every other menu and dialog that opened over it.
  - "Clear session now" signs you out at once. On Linux you stayed signed in until Ikenga was restarted. If it can't be cleared, the menu says so. That is always so on macOS 13, where these pages share their data with Ikenga itself.
  - "Keep signed in", "Clear on exit" and "Ask each time" are gone: a page stayed signed in whatever was chosen. The menu now says that it does.
- c0d8be1: People you share a project with can't open or change its .git folder.

## 0.34.0

### Minor Changes

- acf9d24: The audit log, in sentences
  - Each entry says in words what happened, who did it, from where and when, grouped by day. "Your last answers" in Permissions uses the same sentences.
  - On a server with accounts it opens on everything you may see: what you did, what was about you, and what happened in projects you own. Who may see what hasn't changed.
  - The page says what isn't recorded, such as app lock in a browser.
  - "Export all that match" exports every matching entry, not only the loaded ones.
  - When the log can't be read, it says so instead of looking empty. A damaged log can only be repaired by a person, after a question.
- d685451: Compare shows what is different between two versions of a page, and using one is safe to try.
  - The texts that were changed, added, taken out or moved are listed in words, and whether styles, scripts or pictures differ.
  - Either side can be changed to another version, and the sides swapped.
  - "Use this version" can be undone. If either file was written since, Undo says so and changes nothing. It is off while one of them has unsaved edits.
  - The page that was in use is kept as a copy in the app's own data first, one for each page. You find it under Details and in Saved copies, and can put it back as a new version.
  - A swap that was interrupted is said, and the hidden page can be put back.
  - On Windows, moving a file to another folder and using a version now work.
- 273e55a: Packages are kept apart from Ikenga and from each other.
  - A package's page runs on its own and reaches Ikenga only through the functions made for packages. It can use only the database tables it declares.
  - What a package saved for itself (views, drafts, settings) is kept, and moves along the first time you open one after the update.
  - Before a package sends text to an agent, Ikenga shows you the text and asks which agent should get it. It never goes in as an answer to something the agent is asking.
  - The install page says that a package with a page or a program of its own can contact any website, and which ones it names. Ikenga doesn't limit that.
  - Forms inside packages now also work in the Windows app, with the button and with Enter.
  - The browser package needs version 0.1.1 or newer. Ikenga says so if yours is older.
- a2ffc01: - Quitting from the menu, with ⌘Q or by closing the main window asks first when agents, commands, conversations, runs or automations are still running, or a file isn't saved. With nothing running and nothing unsaved it quits at once. On a Mac, Quit in the Dock still ends everything without asking.
  - Closing the main window quits Ikenga, other windows included. Before, a second window stayed open with no way back.
  - An update never ends anything by itself. On Windows, installing one used to close Ikenga at once; it is now only downloaded, and installed when you restart or quit. Restarting asks the same question.
  - If Ikenga's window stops responding, a system box still lets you quit.
  - When a second window closes, the file you were editing in it comes back as you left it there, not as an older draft.
- 61e0b20: The audit log records more of what people send to agents
  - From a browser or a paired device, messages sent without opening the terminal now have an entry, such as those from the phone's remote page and the Companion. So do starting and resuming runs, sending a comment to an agent, running an action, starting a program in a terminal and starting a scheduled job.
  - An entry says who, from which device, when and to which terminal or run. Never the words. At most one every 10 minutes for each terminal or run.
  - Only what was accepted is recorded. Nothing is recorded for the desktop app itself, as before.
  - A message sent from a phone still arrives when the phone goes offline before the answer.
- 937bd9d: A new studio page for working on one artifact.
  - Look, Comment and Edit text are three plain modes, with the page at desktop, tablet or phone width, its versions along the bottom, and comments, code, page parts and details beside it.
  - Comments are numbered the same on the page and in the list, and say where they stand: not sent, sent, being worked on, done. Done ones can be reopened. You can also comment on the page as a whole.
  - A comment says where it goes before you send it: a session running Claude by name, a new run, or the clipboard. If that session is waiting for your answer, the comment waits too and goes afterwards, so it can't be taken for the answer.
  - You can answer the session's request beside the page. A comment that has to wait says why, goes out by itself afterwards even if you've closed the page, and can be copied instead.
  - Details, and the gallery, say which agent last changed the page, when the project has a record of it.
  - Clicking a part that can't be pictured still lets you comment on it.
  - A text edit changes only that text in the file. Spacing elsewhere stays as it was.
  - Pages up to 10 MB can be edited in the studio. The desktop app showed any page over 4 MB as blank; it now shows it.
  - "Split into files" never replaces files in a folder that exists.

### Patch Changes

- 19b0b68: The desktop app can open your files again. Since roots moved onto projects (WP-05), a project's folder and its extra roots showed in the file browser but every read was refused ("path outside allowlist"), because nothing added them to the list of folders Ikenga may open.
  - A list you never set up now starts with your home folder (as a multi-user server account's does), plus any project folders outside it; Reset goes back to home. A list you edited is left as it is.
  - Creating a project or adding a root to it adds that folder.
  - Settings → Storage → Folders you can open has a folder picker on the desktop and accepts `~` paths.
  - Agents and the iyke CLI can ask for a folder: `GET /iyke/fs-roots` lists them and `POST /iyke/fs-roots/add {path, reason?}` shows you an Allow / Deny prompt; nothing is added unless you allow it. Bridge API 6.
  - Where a folder is refused, in Files, a viewer or the studio, "Allow this folder" adds it. An agent can't press that button, nor Allow in the prompt.
  - A folder on a drive that comes up after Ikenga started opens without a restart.
- acf9d24: Settings and the "Forgotten app lock" guide say that notifications still show their text while Ikenga is locked on your computer.
- 151712e: - With panes side by side, the "New tab" menu, a terminal's right-click menu and a seat's menu are no longer cut off by the pane beside them, and nothing in the pane shows through them.
  - Esc closes a terminal's right-click menu, and no longer reaches the agent or command that runs there.
- fd7d939: A message to an agent is only sent when the agent can take it.
  - The Companion's bar, the remote page, "Ask to fix" and `iyke` seat sends all check first, for Claude Code, Codex, Gemini and OpenCode. If the agent may be asking you something, or something else is typed in its box, the message stays with you and you're told why.
  - Messages now reach Codex and Gemini. One sent to Codex while it works is queued and doesn't stop it, and the bar says "Queued".
  - OpenCode is only sent to when it's free. While it works, the text stays with you.
  - Several lines arrive as one message.
  - For an agent Ikenga can't read (Antigravity, Pi), the bar says so beside the message.
  - An agent, action or automation no longer types into a plain shell. Only you can.

## 0.33.0

### Minor Changes

- 2bd501b: "Always for this project" on a request card now covers only the exact request. It used to allow the whole tool, so saying Always to one command allowed every command, for everyone who has the repo.
  - The rule is for that one command, that one file, or that one connected tool. For a web page it covers the site, which is as narrow as Claude Code's rules go, and the card says so.
  - The card shows the exact rule and its file before you choose. Afterwards it says what was saved, or why it wasn't.
  - It is saved in your own file for the project the request came from (`.claude/settings.local.json`), not in the file shared through the repo. If Git doesn't ignore that file, the card says so.
  - When a request can't be written as a rule for just itself, such as a command with `*` in it, only Allow once and Deny are offered.
  - A settings file that can't be read is never written to.
  - Rules saved before stay as they are. See and remove them in Settings › Permissions.
  - Requests from engine threads no longer offer Always, in Needs you, on Home or on the phone. It saved nothing there and worked like Allow once.
- 4fb8620: App lock, in plain words
  - The lock screen hides everything behind it, and says how long to wait after too many wrong codes.
  - "Forgot your code?" explains what to do without showing the steps to someone passing by.
  - Turning the lock on offers a copy of the steps for a forgotten code. They are also in a new guide, "Forgotten app lock".
  - Settings says who the lock is for, and what it doesn't protect.
- 016229f: A terminal permission ask now waits five minutes for an answer instead of 30 seconds, so there is time to act on the notification from a phone. An ask nobody answers is never allowed for you.
- 3e17795: A new Artifacts page: every page in the project in one list, with search, a filter for each kind, stars and a preview.
  - An artifact and its versions are one row. Picking it shows each version with its open comments, and offers Open, Compare and New version.
  - Stars, and a kind you set, are kept in the app and never change the file. Renaming or moving a file in Ikenga takes them along; renaming it elsewhere loses them.
  - A project folder that is missing or can't be read says so. It no longer looks like a project with nothing in it.
  - When some artifacts may be missing, because a project is very large or a folder can't be read, the page, Home, the sidebar and search all say it. Four times as many files are looked at, starting with those nearest the top of the project.
  - Making a new version never replaces a file that appeared meanwhile, and says when it fails.
  - Old links to one kind of artifact open the new page with that filter on.
- 92c808c: A Changes tab: see what changed in a project, choose what goes in the next commit, commit it, and revert what you don't want.
  - Files are listed under the session that changed them, where its hooks reported the edit and the lines still match. Everything else is under "Not known". A file two sessions changed is listed under both, each with its own lines.
  - Tick a file, or single parts of it, to put it in the next commit. A tick is Git's own staging, so what you stage in a terminal shows here too.
  - Commit runs your project's own hooks and signing, shows what they print, and can be stopped. Nothing is pushed. What an agent stages while the hooks run stays out of the commit.
  - Reverting a file, a part, or everything one session changed saves a full copy first. Undo puts it back, and so does "Saved copies" later on. It never overwrites a newer change. Copies are kept until you delete them, and the list says how much space they use. Settings, under Storage and backup, counts them all and clears the ones whose project folder is gone.
  - A commit can be undone while it is the newest one and hasn't been pushed.
  - If something changed since you looked, nothing is done and the list is refreshed. During a merge or a rebase the tab only shows.
  - In a shared project, people who can write may tick and revert, which the audit log records, and only the owner commits.
  - The sidebar's Files has "All" and "Changed", and its badges no longer need the git package on macOS and Linux. The branch and the count of changes in the status bar open the tab. On Windows the tab isn't available yet, and says so.
- 03e4d44: Chi shows your sessions by urgency, and one at a time in detail.
  - The Chi sidebar lists every session under Needs you, Working or Quiet, with what it is about and one status word. The longest wait comes first.
  - Picking a session opens its terminal and fills the right panel: its open request, time, cost and context, the files it changed and its last tools. Its address, scratchpad, full tool feed and runs are under Details.
  - Picking a session no longer changes where your instructions go. The box always says who it writes to, with one click to write to the session you are looking at.
  - While a session is asking for permission in its terminal, nothing is sent to it: the text would have answered the question. Your draft is kept.
  - What an engine doesn't report shows as a dash with the reason, never as zero.
  - The seat board is still there as "All seats", and says the same about each session as the sidebar, Home and the resting strip.
  - The sidebar starts a little wider, for people who have not set its width.
- 57cc381: Read and continue a Claude session as a conversation, on the desktop and the phone. Turn it on in Settings, under Engines (off by default).
  - Close the device and Claude keeps working; open it on another and carry on.
  - Approve commands and answer questions in place, or from the notification.
  - Attach pictures and files, up to 25 MB each, and see the files Claude makes.
  - Conversations open as panes from the Explorer, the command palette, the new-tab menu, seats, Automations and notifications. The phone gets three tabs: Needs you, Chats and Projects.
  - Deleting a conversation removes Ikenga's copy and its attachments. Claude's own record stays.
- 6ef2f9b: A conversation can continue in a terminal, in the own screen of Claude, OpenCode or Codex, and come back when you leave it there. While it is in the terminal, every device can read it but not write to it. Before it moves, Ikenga tells you that the engine's own permission rules apply there. You can bring it back from any device that may send, including your phone; Ikenga asks before it ends anything.

  Claude sessions you started in a terminal can continue as a conversation once Claude has exited.
- 4929cc1: Conversations can run on Codex too, on the server and in the desktop app, with your own `codex` and its models. Commands, edits and tool servers ask first, whatever rules you saved in Codex, and so does anything a subagent does. Looking around in the project doesn't ask. Tried with Codex 0.179; on Windows itself it needs WSL.

  Also fixed: Codex shows as signed in when it keeps its sign-in in the system's keyring.

  Also fixed: with the desktop app installed, Codex refused to start, in a terminal too ("invalid transport"). The app had added its own tool server to `~/.codex/config.toml` under a name Codex can't read. It corrects that the next time it starts.
- 3b896cf: Conversations can run on OpenCode as well as Claude, on the server and in the desktop app, with your own `opencode` and its own models. Commands and edits ask first, whatever the project's settings say, and so does anything a subagent does.

  Also fixed: on a phone, tapping the model button or the attach button could choose whatever appeared under your finger, such as another permission mode.
- 49bb632: Ikenga starts Claude with the current models: Sonnet 5.6 for Chi and terminals, Opus 5.6 for planning. A model you picked yourself is left as it is.
- 1750205: One place for what needs you. A button in the title row counts every request, problem and failure waiting on you, across all projects, and opens a panel to deal with them (Ctrl/⌘ Shift U).
  - The panel shows the whole command behind a request, not a shortened line, with what Claude says about it kept apart, and how long you have left to answer.
  - It works from the keyboard: arrows move, A allows, D denies, Enter opens, Escape puts you back where you were. An answer that comes too late says so instead of vanishing.
  - A request answered in its terminal, or whose terminal was closed, leaves by itself.
  - The bell and "permissions pending" in the status bar are gone; everything the bell listed is under All activity. Outbox drafts are counted on the Outbox icon only.
  - The title row also has a search box that opens the command palette.
- 359ac6e: A new Home. It opens on what needs you, then a place to give the next instruction, then what is working, what came out today, what is next and what is scheduled. With nothing going on it leads with "What should happen next?" and the sessions you can resume.
  - Requests can be answered right there. One too long to read in full opens in the Needs you panel instead of offering Allow.
  - "Working now" says what each agent is doing and for how long. An agent whose engine doesn't report that reads "open", never "working".
  - Each part says when it is loading or couldn't load, and disappears when it is empty.
  - The widget canvas is behind **Customize**. If you had arranged yours, it stays your Home until you choose the new one, and your layout is kept either way.
  - Home replaces the daily address, so its setting in Settings › Workspace and its button in the title row are gone.
  - In windows under 1100 px the sidebar folds away behind a "Files and sessions" button, and returns when there is room.
  - The status bar's cost now reads "in running sessions", which is what it always added up.
  - Panes opened in the first moments after start are no longer wiped when the saved layout turns out to be empty.
- ed81e57: Ngwa is one list instead of five tabs. What needs attention is on top, each item once with everything wrong with it, and the rest is grouped by kind. Filters, the Store and System check are in the sidebar.
  - Installing asks on one sheet: what the package will be able to do, in plain words with the exact program, folder, site or key beside each, and whether it works in this project or in every project. There are no boxes to tick: **Allow and install** agrees to everything listed. If the list can't be read in full, you can't install. An update that asks for something new shows only that.
  - An item's page says what it does, what it can do, what came with it and where it works. When there are two copies of a skill, you can compare them side by side and keep both or remove one.
  - Replacing or removing a copy says it can't be undone before it happens. Taking back a package's access asks first too.
  - **Compare across projects** shows what is on in each project, or in each engine, and can show only what differs.
  - **System check** says what is broken, what Ikenga stopped, and which places couldn't be checked. A place that didn't answer is never counted as fine.
  - Without a connection the Store still shows the last list it had. A list that fails its signature is never shown.
  - Create starts empty and tells you when a name is already taken.
  - Package settings in Ngwa look like the rest of the app, and an item's address typed in the address bar opens the item.
  - Old links into Ngwa still open the right place.
- ed81e57: First run is one page: check your engine, choose a folder, and start a session, with a first instruction if you like. You can sign in on the page, or look around without an engine.
  - If you already finished setup you won't see it again. If you were part-way, your engine and folder are kept.
  - Theme, shortcuts and packages are no longer part of first run. They are in Settings and Ngwa.
  - Opening an old setup link once you're set up no longer freezes the window.
- b69ed24: Closing a tab no longer ends what runs in it, and one pane can fill the window.
  - Closing a tab or a pane with an agent or a command still running asks first: keep it running, end it, or cancel. Closing several asks once, with one list of what is running and what isn't saved, and Cancel changes nothing. A shell at its prompt closes as before.
  - What you keep running is under "Running, not open here", in the status bar and in the + menu, where you can open it again or end it.
  - An agent that closes a pane can't end anything: what runs in it goes on, and the agent is told so.
  - "Reopen last closed tab" brings a running terminal back as it was. One that has ended says so and offers to start again.
  - Closing a file with unsaved changes offers Save, next to Discard and Keep editing. If it can't be saved, nothing closes. Text and Markdown files now keep unsaved changes through a restart as well.
  - Maximise a pane with ⌘⇧↩ (Ctrl+Shift+Enter), its button or its ⋯ menu, and bring the others back the same way. The others keep running, and terminals keep their size. In a narrow window, one pane is shown at a time.
  - Opening a panel no longer takes the keyboard back from a button you had already moved to.
  - In Changes, a file on a drive that keeps times in whole seconds shows as being written for two seconds after a change.
- fbbfa1e: Panes: the + menu searches sessions, files and pages, starts a Claude or Codex session or a terminal, and lists what is running but not open. The ⋯ menu is in one order, with zoom, width and copy folded in. A strip that can't show every tab has a searchable list of all of them, including those in hidden panes, and can close the ones that ended. A split opens an empty pane, and the last tab can be closed. While you drag a tab, each drop zone says what it does.
- c1ff552: People, devices and links to files, in plain words
  - Phone and other devices shows what each device may do, when it was last seen and what it has open, and warns before a change that would leave nobody able to answer requests.
  - Pairing is one dialog: the code, then four words to check, then what the device may do.
  - People has three views: People, Links to files and Roles. Links moved there from Profile, and each person has a page.
  - On one computer, People shows you and your devices, and says that inviting people needs an Ikenga server.
  - A list that couldn't be read is never shown as empty, and a removal that failed never looks done.
  - Someone with one file whose role answers requests can answer them for the whole project. The invitation and their page now say so, with what stays with the owner.
- 016229f: Tap a session on the phone to read its conversation: prompts, replies, and each tool call folded to one line. Claude sessions and runs show every step; runs on other engines show their text output. A terminal whose session can't be identified says so.
- 016229f: Start a run from the phone: choose the engine and project, write the prompt, and Ikenga opens the run. A run can't ask you for permission, so one that does ask now reads "needs permission" and can be stopped from its screen.
- dbc67a2: Search finds what was said in your conversations, not only their names.
  - On the desktop, Search (Ctrl/⌘ K) has a Messages group. On the phone, the search box in Chats does the same. Both show the line that matches.
  - Opening a result goes to that message, however far back it is, with the words marked. Scroll on from there, or press "Jump to latest".
  - It covers every conversation in every project, with any engine. Archived ones are included and marked.
  - It looks at your messages and the agent's answers. Commands, their output and the agent's reasoning are not searched. Neither is what was said while a conversation was open in a terminal.
  - Capitals don't matter, and "cafe" finds "café". It works in any script.
  - Claude sessions that ran in a terminal are found by name. On the desktop, choosing one resumes it.
  - Someone you share a project with finds only what is in that project.
  - A deleted conversation is gone from search at once. Claude's own record of it also no longer shows up in the lists of runs, unless you go on with that session yourself.
- c1b59dd: Search (Ctrl/⌘ K, or the box in the title row) finds sessions, files, artifacts, actions and settings in one list. It used to be mostly a list of commands.
  - Enter opens. Ctrl/⌘ Enter opens in a new pane beside this one. Shift Enter starts a session with what you typed.
  - Start with `>` for actions only, `@` for sessions or `/` for files. `>` on its own lists every action. With nothing typed you see recent sessions and files.
  - While conversations are on, they are listed too, with "New conversation" among the actions.
  - Files follow the sidebar's "show hidden" and "show ignored" switches. A slow or failed file search says so and leaves everything else working, and files that arrive late never move the row you are on.
  - Mail, finance and outbox pages are listed only when a package provides them. "Open File" and "Switch Adapter", which did nothing, are gone.
  - Screen readers hear how many results there are and which one is selected, Tab stays inside the window, and closing it puts you back where you were.
- b48e8c8: `ikenga-server` can own a Claude conversation: a turn keeps running with no device connected, and any device can pick it up. Off by default. The chat socket's old Antigravity-only messages are gone.
- 2bd501b: Settings has sixteen pages in four groups, You, Agents, Connections and Ikenga, each using the full width. Old addresses lead to the page that has the setting now, and search takes you to the control itself.
  - **Permissions** is new. It lists what Claude Code never asks about and what it always refuses, says which settings file each rule is in, and adds or removes one at a time without touching the rest of the file. Changing a file shared through the repo asks first. A file that isn't valid JSON is reported and never written.
  - **Answer from Ikenga** replaces "Hold PreToolUse" in each terminal, with one switch for all of them. Only real permission requests are held, and one nobody answers in five minutes stays in the terminal: it is no longer refused for you. It is off until you turn it on, also for terminals where the old switch was on.
  - **Services** shows every service, what uses it, and whether it is set up, missing a key or not used. A saved key is never shown; you can only replace or remove it.
  - **Keys** puts conflicts on top and says which action wins and where. Press a key in the search box to find what uses it.
  - **Layout** shows, hides and reorders the sections of the Project sidebar.
  - **Notifications** chooses what is listed under Needs you, in the desktop app too.
  - The **Conversations** switch is on the Engines page.
  - **Storage and backup** has backups, data health and folders in one place.
  - The Project scope switch works again when you start from Personal.
  - An address with a dot after its question mark, such as `/settings/appearance?show=appearance.theme`, opens the page instead of looking for a file.
- c296335: New pages for to-dos, scratchpads and automations. Home, the sidebar and each page now read the same list, so they can't disagree.
  - **To-dos** are grouped by blocked, in progress and open. A to-do says who has it and what it waits for, and offers Answer when its agent is waiting on you. Done and Cancel can be undone.
  - **Scratchpads** open beside their list. If an agent writes in one while you type, both texts stay and you choose: keep both, yours or theirs. What you typed is kept through a failed save, a closed tab and a restart. Making one with a name that exists no longer empties it.
  - **Automations** puts what failed first, with what the last run printed. Editing opens with the automation in it and keeps the settings the form doesn't show, such as retries. A new automation works on a computer that has none yet.
  - An agent can no longer replace words you wrote in a to-do or scratchpad without having read them. Everything written before this update is protected the same way, since nobody recorded who wrote it: an agent that overwrites an older scratchpad, or an older to-do's words, without reading it first is now refused and told what to send. Agents can sign what they write, and you see who added and changed it.
  - A list that couldn't be read says so and offers to try again. It no longer looks empty.
  - The Outbox page tells apart not installed, turned off, not running and couldn't be read.
  - In the browser version, to-dos and scratchpads say they are in the desktop app.

### Patch Changes

- f534a97: A comment sent to a Claude session arrives, and is never taken for an answer.
  - The line was typed into the session without being sent. It now goes as a message.
  - While the session asks you something, or when Ikenga can't tell, nothing is typed. The comment is kept and you hear why.
  - What you were typing in that session is neither sent nor lost.
  - With several Claude sessions running and none chosen, Ikenga asks which one instead of picking.
- 8a8771f: The Explorer's Files list updates by itself when files are added, renamed or removed. A terminal that starts at the same moment as another no longer risks missing its shell integration.
- 1859aeb: The Explorer's Files list keeps up in more cases: search results update by themselves, files made while a browser was disconnected appear once it is back, and more than 64 folders can be open at once.
- 0bf7b99: Eight fixes around Home, the sidebar, Ngwa and Settings. "New Claude session" on Home opens a session instead of a "Not Found" page, and Home shows only shortcuts that really work. The sidebar's Artifacts list shows what is on disk, not only what you opened before. Its Sessions list shows this project's sessions first, with sessions in other folders one click away. Sections you hide in the sidebar stay hidden after a restart, and a new Sections button brings them back. In Ngwa, item names stay readable in a split pane, and the 1 to 5 hints that did nothing are gone. In Settings, connectors stay listed after you set them up, so you can change them.
- a840b4a: A package keeps its settings when it updates, when you turn it off and on, and when you switch projects. Before, each of these put them back to the defaults. Uninstalling still clears them, and an update that fails goes back to the version you had.
- 503c30a: A message to a terminal stays in the box until the terminal has it.
  - If a background terminal can't be reached, or has ended, the text is kept and you're told why.
  - What you type while a message is on its way is kept too, and pressing Enter twice sends it once.
- 8a8771f: Splits, tabs and addresses made in the first moments after Ikenga opens are no longer lost. The workspace now appears once your saved layout is in place, instead of showing a default pane first and replacing it.
- 4fb8620: Inviting someone to one file now says when their role also lets them change the project's settings.
- d627932: An agent started with an instruction, such as with Shift+Enter in search, no longer gets that instruction again when the app restarts or you start its tab again.
- fbbfa1e: - An agent can no longer press a button that ends a session, discards unsaved work or commits. It is told that only a person can.
  - Closing a shell with a job still running in the background asks first. On macOS, a shell waiting at its prompt closes without asking.
  - In Changes, what a failed check printed is shown once.
- 016229f: Tapping a "run finished", "run failed" or "run cancelled" notification on a phone now opens that run. It used to do nothing there.
- 17be45c: The phone's "send to" list no longer offers past Claude sessions that can't take a message; sending to one always failed. You can still open and read them.
- 7fcaf69: Renaming or moving a file never replaces one that appeared at that name a moment before. Changing only the case of a name ("a.html" to "A.html") now works on macOS and Windows.
- 0bf7b99: Six controls now do what they say. A Claude terminal that has exited can resume its conversation; starting a new one is a separate link. The terminal's change list shows the files the agent edited, including earlier ones, and no longer has Stage, Revert and Commit buttons that did nothing. In Ngwa, the SKILL.md tab shows the real file, the Files tab no longer lists made-up files, and package settings no longer offer a project scope that did not exist. When comparing two versions of an artifact, "make main" appears only on the other version, and a swap that fails puts both file names back. Turning on a hook for Codex writes JSON into `hooks.json`, not TOML.
- cd68a63: Editing a page in the studio no longer loses your edits or an agent's.
  - What an agent saves shows at once. If you have unsaved edits, the studio asks which to keep instead of saving over the file.
  - Edits made on the page now wait for Save, like edits to its code.
  - Unsaved edits are still there after a failed save, another tab, or a restart. Closing the tab asks first.
  - An edit that can't be put in the file, such as text a script draws, is kept and shown so you can copy it.
  - The manifest form keeps fields it doesn't know.
  - Files over 2 MB, or that aren't plain text, can be looked at but not edited in the studio, as in the file editor.
- b689f31: A conversation in a terminal comes back to Ikenga only once its engine has really gone, also when Ikenga looks at the very moment the engine is replacing its own program.

## 0.32.3

### Patch Changes

- 3ff079f: An outside link to a markdown file now shows it as a readable document (headings, lists, tables, code, front matter) instead of its source. The file's own HTML is shown as text, links show their address as plain text, and only images stored inside the file are shown.
- 3ff079f: A teammate with a read-only share now sees files as plain rendered views, with no Edit button. The Share sheet's three tabs are now "Email invite", "Invite link" and "Outside link", so two of them no longer read "Link".

## 0.32.2

### Patch Changes

- d5d4f2a: A shared file that sits in its project's top folder now loads the images and styles beside it, and nothing in the folders below.
- d5d4f2a: Accepting an invite to one shared file now opens that file, and the Files panel lists it instead of showing an error.
- d5d4f2a: A teammate given one shared file can now open it by its project-relative path, such as `notes.md`.

## 0.32.1

### Patch Changes

- 2b9df11: The provisioner now writes `IKENGA_FILE_LINKS=true`. It wrote `1`, which the server rejects at startup, so turning outside links on with `FILE_LINKS="1"` in a profile would have stopped the server from starting.
- 2b9df11: Checking an outside link without fetching it no longer counts as someone opening it. A HEAD request, which link scanners and chat previews often send, used to raise the open and download counts, write an "opened" entry in the activity log and send you a "Someone opened your link" notification even though no file was sent. It now gets the same answer as before and records nothing.
- 2b9df11: An outside link can no longer point at a file that has more than one name (a hard link). A hard link placed in a normal folder could expose a file from a hidden folder or from the account's own internal data.
- 2b9df11: Outside links now answer every unusual request the same way. An OPTIONS request to a link address got an empty "OK" from the server instead of the usual "This link isn't available" page, and the refusal of a passcode sent from another website lacked the headers that keep link pages out of search engines, browser caches and referrer logs. Both now get the same treatment as every other link answer.
- 2b9df11: An outside link can now only point at a file your own account owns. Before, an account could add a system folder such as `/etc` to its file roots and then share files it did not own, like `/etc/passwd`. The server now checks who owns the file both when the link is made and every time someone opens it, and a file that fails the check gets the same "not available" answer as any other link that can't be opened.
- 2b9df11: The Share sheet no longer breaks its layout when an invite link is shown. A long link stretched the sheet's contents past its edge, pushing the "What they will be able to see" list and the Done button outside it.

## 0.32.0

### Minor Changes

- e82a7f6: Word documents (.docx) now preview in the viewer as a readable page, with headings, lists, tables and images. Older .doc, PowerPoint and OpenDocument text files show a clear "can't preview" note with a Download button instead of a blank unknown-file view.
- e82a7f6: When a server has outside file links turned on (`--file-links` / `IKENGA_FILE_LINKS`), a link now opens a simple page at `/s/…` on the server's own address: the file's name and size, a preview for PDFs, images and plain text, and a Download button. A link with a passcode asks for it first and remembers it for an hour. Expired, revoked or unknown links all show the same "This link isn't available" page, repeated wrong passcodes lock the link for an hour, and an installed app no longer catches `/s/` links. With the setting off, every `/s/` address shows the "not available" page. Making links from the app comes in a later release.
- e82a7f6: Servers with accounts can now be set up to let people share one of their own files with someone who has no account, by an outside link. This release adds the groundwork only: where links are kept, the setting that turns them on (`--file-links` / `IKENGA_FILE_LINKS`, off by default, and `FILE_LINKS=1` in the provisioner for public HTTPS hosts), and the requests to create, list and revoke links, including an administrator view of every account's links. The public link page and the controls in the app come in a later release, so nothing changes for anyone until both have shipped and the setting is turned on.
- e82a7f6: You can now make an outside link to a file from the app. When the server has file links turned on, a file's Share… menu (in Files and in the viewer) has a "Get a link" option: pick how long it lasts (1, 7 or 30 days, or never) and an optional passcode, and the link is shown once with a Copy button. It can't be shown again, so copy it then. Settings, People, Profile has a new Links panel listing the links you made, how often each was opened and downloaded, and a Revoke button. Admins also get an All links view to filter by account, revoke one link, or revoke all of an account's links. Nothing shows unless the server turned file links on.
- e82a7f6: Download any file from the Files list or from a viewer. Right-click a file and choose Download, or use the same item in the viewer's menu. In a browser the file is saved straight from the server, so big files no longer have to load into the page first. On the desktop app the control still says "Open in default app".
- e82a7f6: Add a streamed file download route to the server (`GET /api/fs/download`). It saves a file straight from disk to the browser without loading it into memory first, follows the same access rules as opening a file (including inside a shared project), refuses folders, and only shows PDFs, common images and plain text inline.
- e82a7f6: When someone opens a file you shared with them, the file now opens straight away, and a shared web page or Markdown file loads its own images and stylesheets from the folder it sits in. Nothing outside that folder, and nothing in it beyond reading, is opened up.
- e82a7f6: Share a single file from where you see it. Right-click a file in the Files list, or open the viewer's menu, and choose Share…. The invite sheet opens with "One artifact" selected and the file's path already filled in. The item only appears when you can invite people, and not while you are inside a project someone shared with you.

### Patch Changes

- e82a7f6: Outside file links now record who opened them. Each open or download of a link appears in the owner's audit list (once per visitor and hour, with the visitor's address and browser), the link's open and download counts and last-opened time update, and the owner gets a notification, and a push on an installed app, the first time anyone opens the file. Still off unless the server's file links setting is on.
- e82a7f6: Images referenced by a relative path in a Markdown file (for example `![](./chart.png)`) now show up in the viewer, in the desktop app and in a browser session. Images outside the document's folder are refused, and web and inline images are unchanged.
- e82a7f6: Images, audio and video that can't be shown no longer leave a black or empty box. The viewer now says what went wrong and offers a Download button. HEIC, HEIF and TIFF images go straight to that message instead of failing to load.
- e82a7f6: Fix the PDF viewer's **Download** button in a browser session. It did nothing (or saved an empty file) once the PDF had rendered, because the PDF renderer had taken the loaded bytes for itself. Downloads now save the full file.
- e82a7f6: Very large files no longer freeze the viewer. A file over 25 MB now shows a "too large to preview" message with a Download button instead of trying to load it. Other files open exactly as before, and the generic file view now reads the size without loading the file.
- e82a7f6: In a browser session, a refused request now says why (for example "expired: this share has ended") instead of a bare "HTTP RPC error: 403 Forbidden".
- e82a7f6: In a shared project, a file path without a leading slash now opens relative to the shared folder, and a refused path no longer reveals folder names on the host. A missing file and a file you may not see now give the same short answer.
- e82a7f6: Audio, video and HTML previews now open files whose names contain `#`, `?`, `%` or spaces (for example `Report #2 50%.html`). Previously the name was put into the preview address unescaped and the file failed to load.
- e82a7f6: Spreadsheets in the viewer now show dates and numbers the way Excel does (real dates and formatted amounts instead of raw serial numbers). Very long sheets show the first 2,000 rows with a "showing first N of M rows" note instead of freezing the pane.

## 0.31.4

### Patch Changes

- 1efbfef: Release builds now run on Node 22. The 0.31.3 desktop build failed because a new skill in the pkgs repo needs a Node feature that Node 20 lacks, so 0.31.3 was never published and its changes ship in 0.31.4.

## 0.31.3

### Patch Changes

- b7b1cf7: In a remote web session, the Default project's Files panel now shows the signed-in person's home folder as its root when the project has no root path configured, allowing files written in their own workspace to be browsed and opened.
- 0fd5762: In a browser session, the viewer now says why it can't open a relative path, instead of showing a raw "path does not exist" error. A relative path is resolved on the server against its own working directory, which in a shared project is the owner's home, so the file was never where the reader expected.

## 0.31.2

### Patch Changes

- 868cc17: The PDF viewer now has a **Download** button. In a browser session it saves the PDF; on desktop it opens the file in the default app. Before, a PDF could be read but not saved from a browser.

## 0.31.1

### Patch Changes

- 282d53c: Fix pkg views (the Outbox approvals page first) failing inside a shared project. In a share an Operator got "Can't read the outbox queue here … HTTP RPC error: 403": before it serves any `host.*` verb the pkg host reads the pkg's manifest through `pkg_preview_manifest`, and that call was owner-only, so even the share-routed `host.paActions.list` was refused. `pkg_preview_manifest` is now share-reachable (same `files` capability). An installed pkg answers by exact path, since its manifest is operator-installed and non-secret; any other path is still confined to the shared project. Raw `db_query` / `db_exec` stay owner-only.

## 0.31.0

### Minor Changes

- 9c13d38: **Check now** for server updates. Settings › About › Server updates gets a button that asks the box to look for a release at once, instead of waiting for the daily check.
  - New admin-only route `POST /api/server/update/check`, with the same access rules as `/apply`. It writes `update-check-request.json` next to the apply request, at most once a minute. The view adds `check_pending`, `check_stalled` and `can_check`.
  - `provision.sh` adds the `check-request` action and two units, `ikenga-update-check-request.path` and `.service`. The service removes the request when it stops, and skips the check if one ran in the last minute.
  - **Operators:** upgrades don't refresh `provision.sh` or its units. Run `sudo scripts/server/provision.sh install-update-units` once from a checkout of this release to enable the button. Until then, the panel says the check was never picked up.

## 0.30.0

### Minor Changes

- 2c144d3: Outbox round 2 (plans/outbox-redesign D-15, D-16, G-CONTRACT r2).
  - **Email attachments.** `host.paActions.update` accepts `attachments`: up to 20 `{ url, name? }` entries, each URL https. The key is type-checked by the iframe host and by the Rust store (also in the box broker, before the row lookup), merged into `edited_json`, and folded into `item.attachments` on approve.
  - **Social-queue posts are edited at the source.** An edit to a draft whose item carries `social` no longer touches `edited_json`. The patch (`body`, `firstComment`, `media`, `scheduledIso` only) is applied to `item.social`, the Buffer fields are re-derived exactly as the sender's `buildSocialItem` derives them, and the draft (`awaiting` → `edited`) and its linked `social_queue` row (`content`, `media_url`, `scheduled_for`) are written in one transaction. Edits are checked against the sender's rules and refused as `social_refused: <code>: …` using the sender's problem codes (`over_280`, `x_no_first_comment`, `bad_media_url`, `bad_scheduled_for`, …). X threads are read-only. Golden fixtures generated from the sender's own code pin the derivation.
- 4e7a593: The Outbox is now one inbox in the outbound pkg. The shell's approve-gate panel is retired, and `/outbox/approvals` (plus the rail, status bar, ⌘K and menu entries) deep-links into the pkg.
  - **Saved edits merge.** They no longer replace earlier edits.
  - **Reschedule** moves `scheduled_at`.
  - **Approving folds every saved edit into the payload**, so the send worker sends what the reviewer saw.
  - **Reject reasons are stored** in `reject_reason` (migration 0074).
  - **New `host.paActions.list` verb**, routed through the box broker inside a share. Commit carries `seen`, and reject carries an optional reason.

## 0.29.1

### Patch Changes

- ac4086d: Outbox approvals now has its own icon in the left rail, right after Ngwa, with the pending-approvals count as a badge. It shows only while an approvals backend is active (and, inside a share, only for operators), and the Explorer Views row for it is gone. On desktop, every installed and enabled app pkg that contributes a view now gets a rail icon automatically (one per pkg, none if you already pinned it); disabling or uninstalling removes it. Right-click an app icon and choose "Hide from rail" to hide it; the pkg's row in Explorer Views has a "Show in rail" button to bring it back. The remote box has no pkg runtime, so it shows only Outbox approvals.

## 0.29.0

### Minor Changes

- e638e1d: Settings → Integrations has a "Sender (box)" section, shown only when the app is open against the box (never on the desktop), to set the box sender's credentials without a terminal loader. Every member gets a "My outreach mailbox" card (SMTP and IMAP, ports defaulting to 465 and 993); admins also get cards for Ruby's mailbox, Buffer, Listmonk, the help-centre CMS draft key and the Tasks token, and can clear anyone's mailbox. The values go to the sender's own vault, never to an account vault a pkg or Chi can read, and are never returned: status shows set or not set, value lengths, who changed it and when, and what a mailbox still needs from whoever runs the box. Password and key inputs are write-only and cleared on save. Save runs the sender's login test first and saves only if it passes (a key with no live check says "format checked only"); clearing asks in-app first. The server relays `vault.status|set|test|clear` to the sender socket as the signed-in account (identity and role come from the session, never the request), applies the same member/admin rule before the sender does, and writes a `sender.vault_changed` audit row (key names only) that carries the sender's event and a ready-to-post note line for the founder. The Mattermost note itself is not posted by the server yet. New route: `POST /api/sender/vault/:op`; it needs a password session or a full-access device and is refused inside a share.

### Patch Changes

- 3b96ce1: Explorer Views now shows an Outbox entry (with the pending-approvals count) automatically when an approvals backend is active: the `com.ikenga.outbound` pkg installed and enabled (or drafts present) on desktop, the sender approvals socket live on a remote box, and operators only inside a share. Adds the read-only `outbox_approvals_status` RPC arm.

## 0.28.1

### Patch Changes

- 0d5e3bc: One secret that fails its keychain round-trip no longer blanks the whole vault. The secrets migration now sets that single entry aside ("needs re-entry") and migrates the rest, so env-vault publication, and the jobs that depend on it, keep working. Settings → Secrets shows a "Needs re-entry" group with Enter again and Remove. A locked or unreachable keychain, or more than half the entries failing, still fails closed as before. Per-entry failures are now logged with their class (names and lengths only, never values).

## 0.28.0

### Minor Changes

- bf738df: `chi_run` takes an optional `toolPolicy` that limits what a Claude Code run can do, so a caller serving a person with a restricted toolset (the Mattermost bridge) can enforce it in the daemon instead of in a prompt. The policy is `{ tools, allowedTools, disallowedTools, mode, strictMcp, settingSources }`: the daemon builds the claude argv with `--tools`, `--allowedTools` and `--disallowedTools` (one argv element per rule), `--strict-mcp-config` with no MCP config, `--setting-sources` as given and `--disable-slash-commands`, and runs it in `dontAsk` mode, which denies any tool that is not allowed immediately, with no prompt and no `awaiting_auth` parking. If the engine asks for a decision anyway, the run is killed and failed rather than left waiting. The policy is stored with the run (migration 0073) and re-applied on `chi_resume`; a policy run whose stored policy is missing or unreadable refuses to resume rather than run unrestricted. An unknown or malformed policy field, an explicit `null`, or a policy on an engine other than claude-code fails the call and creates no run. A `persistent` policy run stays in-process (the detached chi-runner builds its own argv and cannot apply a policy), says so in the result's `error`, and does not survive a daemon restart. Allow rules do not confine reads: read-only Bash commands and Read still run, so the run's cwd stays the read boundary. `/api/health` now returns `capabilities: ["chi.toolPolicy"]`, which a client must check before starting a policy run; a daemon without it cannot apply one. Runs without `toolPolicy` are unchanged.

## 0.27.2

### Patch Changes

- 3a56072: In a shared project, the Outbox now gives each person their own publisher-outreach queue. The box broker (not the page) filters the owner's drafts by the outreach block each one carries: Ada sees and can edit, approve or reject only her own outreach emails, Chinedum sees all of them, and any other member sees none (the Ruby reply drafts are unchanged). A draft a member may not see cannot be fetched, edited, approved or rejected by id either, and answers like an id that does not exist, including for a request that is malformed (a commit without `seen`, an update without `patch`) or made while the approval service is down. A member who has the share can still reach the owner's session tools, so this separates the Outbox, it does not keep the drafts secret from them. Outreach emails are listed in send order (by their rank, grouped by person in Chinedum's view), carry their rank, and show the sender's state: "queued for tomorrow" for an approved email the day's cap is holding, "suppressed", and a banner "Sending is paused until Chinedum resumes" while sending is paused. These labels are display only and fail soft: if the sender cannot be reached the emails still show, unlabelled. Outreach emails are approved one at a time: Approve all skips them. The set of viewers can be changed with `IKENGA_OUTREACH_VIEWERS` on the box (default `ada=ada,chinedum=*`).

## 0.27.1

### Patch Changes

- 2bbbe15: The Outbox approvals screen no longer offers Approve & Send on a draft that has already failed, been approved, or been sent (it now says why: "failed to send, use Retry" or "cannot be approved again", "already approved, waiting for the send worker", "sending now"). A network failure while approving shows "Couldn't reach the box (network error)…" with what to do, instead of the browser's raw "Failed to fetch"; an HTTP error from the box is explained the same way.
- c8bd00d: In a shared project, the Outbox now shows "Approved by @name, sending" on a draft the box's approvals ledger has already approved (a Mattermost thumbs-up, say) instead of leaving it looking unapproved until the send worker catches up. Such a draft has no Approve button and is skipped by Approve all. This is display only: the box only annotates the list, and approving or sending works exactly as before. A waiting app update ("A new version of Ikenga is ready. Reload to update") is now a persistent banner across the top of the app until you reload, instead of one notice in a queue that other notices could hide. A share viewer no longer sees "Couldn't read the 'resume terminals' setting (forbidden)".

## 0.27.0

### Minor Changes

- 8d0c57b: Approve drafts from inside a share. In a share of an agent's project (on the box: Ruby jobs) an Operator can open `/outbox/approvals`, edit, approve and reject the owner's drafts. A Reviewer or Guest gets a clear "needs the Operator role" message and nothing else.

  Approving records a ledger approval as the authenticated viewer, written by the broker (root), never by the owner's daemon: the broker checks the role, asks the sender's approvals socket for the draft, recomputes the canonical hash of the row the viewer was shown (contract v1, pinned by its test vectors) and only then sends the `source: "shell"` approve message and tells the owner's daemon to commit. No sender socket, a refusal, or a draft that changed since it was shown means nothing is approved and the error appears on the draft. Socket path: `IKENGA_APPROVALS_SOCKET` (default `/run/ikenga-sender/approvals.sock`). `pa_actions_list/update/commit/reject` are now share-reachable (same capabilities as before); `pause` and `retry` stay owner-only. Desktop and own-workspace behaviour is unchanged.

## 0.26.13

### Patch Changes

- 8275b97: Accepting a share invite no longer loops back to the spent invite link. The workspace saved `/remote/invite` as an open tab, so the reload after accepting restored it and sent the browser back to the used link. Invite and pair pages are no longer restored with the saved layout.
- 41d55cb: Opening a shared project no longer drops you into onboarding. In a share every request goes to the Owner's account, so the shell was loading the Owner's personal settings: an Owner who never onboarded (a bot account, say) sent every viewer to the first-run wizard, and changing the theme in a share would have changed the Owner's. While a share is open the shell now keeps the viewer's own settings and writes none.

## 0.26.12

### Patch Changes

- 756ea7a: Projects other people shared with you now appear in the project switcher (the title-row project chip and the ⌘P palette) under "Shared with you", not only in Settings → People & devices. Inside a shared project the chip shows its name with a "shared by …" marker and the switcher's first item is "Leave shared project"; picking one of your own projects from there leaves the share before switching.

## 0.26.11

### Patch Changes

- 4efe56e: Accepting a share invite while already signed in no longer says "This invite link is incomplete". The invite page drops the token from the address bar after reading it, and a signed-in visit mounts the page a second time; that mount now reuses the token read by the first.

## 0.26.10

### Patch Changes

- 5da35f8: Database migration 0072 adds the `demos_booked` table (sales demo bookings). It uses `CREATE TABLE IF NOT EXISTS`, so an install that already has a hand-made copy keeps it, rows and all; every other install, including the Ikenga box accounts, gets the same schema.

## 0.26.9

### Patch Changes

- 568934f: Server provisioner: three new optional profile keys for shared projects (a profile without them behaves exactly as before). `PROJECTS_ACCESS=("project=account [account...]")` restricts a project to exactly those accounts: its mirror is readable by them alone (read-only ACLs plus default ACLs, never world-readable even with `PROJECTS_READ=world`), a re-run revokes anyone no longer listed and closes a mirror that was world-readable, clones are created only for the listed accounts (an excluded account's existing clone is reported and never touched), and `refresh-projects` fast-forwards only the intersection with `PROJECTS_FASTFORWARD`; a restricted project's deploy token that is scoped to an outsider stops the run. `PROJECTS_PUSH_TOKEN_SECRETS=("project=SECRET")` lets accounts without a GitHub login push to the upstream: each clone gets a repo-local credential helper scoped to the upstream URL that reads the token from that variable in the session's environment at push time (the value is never written to a config, file or log), and the secret must reach every account of the project. `PROJECTS_SHARED_MAIN=(project)` makes a team repo's clones track `origin/<branch>` at the upstream (fetch and push) instead of `<account>/main`, and `refresh-projects` fast-forwards them from the upstream as the account.

## 0.26.8

### Patch Changes

- f4c055d: Server provisioner: a project can now have its own git deploy token. The new optional profile key `PROJECTS_TOKEN_SECRETS=("project=SECRET_NAME" ...)` names a `[root]` secret for a listed project, and every other project keeps using `PROJECTS_TOKEN_SECRET` (a profile without the new key behaves exactly as before). This is needed because a GitHub fine-grained token belongs to one owner, so an organisation's repos and a personal repo cannot share one. Each token stays in its own 0600 file delivered through `GIT_ASKPASS` (never argv, the URL or a repo config), a project with no token is fetched with no credential at all, and a typo'd or duplicate project name, an unusable secret name, or a secret missing or repeated in `SECRETS_FILE` stops the run before anything is fetched.

## 0.26.7

### Patch Changes

- deb6d66: Server: the release tarball now ships `chi-runner` next to `ikenga-server` (built from the public iyke-cli repo at a pinned commit, for both amd64 and arm64). Until now the headless server could not find it, so persistent Chi runs quietly fell back to in-process runs that died with every restart ("chi-runner not found"). With the tarball carrying it, a persistent Chi run survives a server restart or upgrade. Upgrading with `provision.sh upgrade` installs the new `chi-runner`, keeps the old one as `chi-runner.prev-<version>`, and puts it back if the upgrade rolls back; upgrading to an older release that has no `chi-runner` still works.

## 0.26.6

### Patch Changes

- 0dcffc3: Fix "Reload to update" in the browser app. The button could do nothing at all when the new version had already taken over (for example after updating from another tab), leaving the banner stuck on an old front end. It now reloads in that case, and if another tab updates, this tab shows the banner so you can reload when ready instead of silently running old code. The reload is also no longer blocked by the "Leave site?" prompt about open terminals (they live on the server and come back), but it still asks first if you have unsaved edits.

## 0.26.5

### Patch Changes

- 3d93554: Server: the app lock now works per account on the daemon, and the server enforces it rather than only showing a lock screen. While an account is locked, everything but checking the lock, unlocking and the box's health is refused: terminals pause and show nothing (not even scrollback), and repaint cleanly on unlock; anything typed or sent to a chat behind the lock screen is dropped instead of running later; no new terminal can be started; file watching goes quiet and file previews, backups and device or sharing changes are refused. Unlocking is rate-limited, and abandoning an unlock attempt part-way no longer lets a second check start, so it can't be used to exhaust the server's memory.

## 0.26.4

### Patch Changes

- 0d576da: Server: the provisioner can now run your own scripts after a provision, an account sync or an update. List them as `ADDONS` in the profile; each must be a root-owned script that nobody else can write, or it is refused. A script that fails is named in the output with its exit code, and an update whose script fails exits with its own code (5) and a clear message instead of being reported as "did not start".
- 8047db4: Fix the macOS and Windows desktop builds, which failed in 0.26.3 because the access layer referred to a constant in the Linux-only broker module.

## 0.26.3

### Patch Changes

- dd7929e: The Ikenga daemon can now back up and restore an account's data from the browser. You can export your database as a `.ikbak` file and download it, and import one to put your data back. An import is checked against the current database layout before anything is replaced, so a broken or foreign backup is refused and your existing data is left alone. If the restore fails part-way, the daemon puts your previous database back. This works on a single-user daemon and, through the broker, on multi-user servers, where each account only ever restores into its own data.
- e58771f: Server: pkg tool calls, MCP calls and sidecar calls now work from a browser session. Each account runs its own sidecars under its own user, capped at 8 per account, and they are stopped with their whole process group when idle or on shutdown. A pkg runs for an account only when an admin has assigned it and approved its trust for that exact version and permission set. Built-in `com.ikenga.*` pkgs count as built-in only when they sit inside the configured pkgs folder. The T1 broker again passes the request host through, and the T0 owner's own devices can use assigned third-party pkgs.
- 72eeb20: Terminal permission asks that end with nobody deciding them now always leave an audit record. This covers a gate that times out on the desktop, a decision made when its row is gone, and an ask left open when the daemon or the desktop restarted. The restart record is written again on the next start until it really lands, so a crash or a failed write cannot lose it; the cost is that it can occasionally be written twice. On a multi-account box the broker now tells each account's process exactly which records it saved, instead of marking every waiting row done. A box or desktop with nowhere to record no longer retries these forever at every start.

## 0.26.2

### Patch Changes

- be58de4: Ngwa on a server: what the headless daemon does not run (package runtime, trust, engine placement) now reads as one muted "On this server: … are desktop-only" line with a Details list, instead of a red error banner per capability. The daemon marks those sources with a typed `unavailable` field, so a real failure keeps its red alert. The daemon also now serves session usage: it scans only the signed-in account's own `~/.claude/projects` (read-only, no symlinks followed, capped by files, bytes and time), so the Sessions column fills in instead of showing a notice.
- 1e0e08c: Ngwa Store on a server: a registry skill or bundle that the signed catalog also lists ("also: npx") now installs from a browser session. It goes through the Ọba path into the signed-in account's own vault, at the catalog's pin, with the same closure and consent as a catalog row, and an unpinned source needs its own tick. Real packages (apps, engines, tools, a "skill" that ships a sidecar, MCP server or UI, or a skill with no catalog source) stay operator-installed, and their Install button in the list is now disabled with the reason, not only in the sheet. The desktop is unchanged.

## 0.26.1

### Patch Changes

- 98d1e3b: `provision.sh sync-accounts`: an account's project clone now pushes to the project's upstream, not to the read-only local mirror, so `git push` from a box terminal works with the account's own `gh` login. New clones get the push URL at creation. Existing clones are repointed only while their push URL still equals the mirror.
- f8b92a3: `provision.sh`: new `gh` LIB installs the GitHub CLI from GitHub's apt repository, with its signing keys pinned like the Postgres and gcloud repositories. Each account signs in for itself with `gh auth login` in its own terminal, and the box holds no GitHub token for anyone. The example profiles include it.
- 61d0ed5: Serve hardened git branch and dirty status to shared-project members and remote browser sessions. The read runs git against a private sandbox git dir with an allowlist-sanitized config, refuses repositories that use alternate object stores or symlinks under `refs/`/`objects/`, refuses an index naming paths outside the project, and serves shallow and split-index repositories. Dirty submodules are not shown (status runs with `--ignore-submodules=all`, because a submodule's own config is untrusted).
- e1531f4: Status bar: admins in a browser tab get a compact server-health chip (dot plus "Server" or the worst reason, e.g. "Memory 88%"). It shares the Settings server-health query, polls every 60 s while the tab is visible, and opens Settings > About.

## 0.26.0

### Minor Changes

- 38996b1: Install and update Ngwa skills, agents, commands, hooks and MCP entries from a browser session. The daemon now serves the Ọba git / npx installers (`oba_install_git`, `oba_install_npx`, `oba_install_bundle`, `oba_install_with_deps`, `oba_resolve_source`, `oba_update`, `oba_check_update`, `oba_auto_update_all`) as the signed-in account (its own HOME and vault under multi-user mode). They are owner-class `install`: a share member never reaches them, and a paired device needs the full tier. A remote install fetches over https from a public host only (no `file://`, `ext::`, local path, `git@`, IP or internal host, credentials), refuses `local` sources and any symlink that leaves the fetched tree, runs git/npx with a scrubbed environment (no `IKENGA_*`, no `GIT_*`, lifecycle scripts off) under per-spawn and per-install deadlines, and one install at a time. `oba_install_local` stays desktop-only. In browser sessions the Store disables registry-package install/update with "Packages are installed by the server operator", and Add-from-URL stops a local path with "Local installs are desktop-only"; the desktop is unchanged.

## 0.25.0

### Minor Changes

- 36a2328: Browser terminals against a remote `ikenga-server` show typed characters immediately (predictive local echo, mosh-style), drawn dim and underlined until the server's echo confirms them, and rolled back cleanly when it doesn't. Never predicted: echo-off prompts, full-screen apps (Claude Code's input box excepted), pastes, control and escape keys, or after recent mispredictions. Auto turns it on above 80 ms measured round trip; Settings → Engines → Terminal & shells has Auto / Always / Off. Browser keystrokes now travel over the terminal's WebSocket, in order, instead of one HTTP request per key, which a jittery link could reorder. The desktop app is unchanged.
- 6700333: `provision.sh tunnels`: SSH tunnels as hardened systemd units on a server box (runs before `backups` in the full provision run). A profile `TUNNELS` list gets one `<name>-tunnel.service` each, run by a single `ikenga-tunnel` system user with one ed25519 key per box (generated once, never regenerated) and a `known_hosts` written only from the profile's pinned `TUNNEL_KNOWN_HOSTS` (no trust-on-first-use; a tunnel without a pinned key is refused). Every profile field is strictly validated, a symlink or foreign owner anywhere in the tunnel user's tree is refused, and root only touches that tree as the tunnel user. Each run prints the exact `restrict,port-forwarding,permitopen=...,from=...` authorized_keys line to install on the remote host. An existing hand-made tunnel unit with the same effect is adopted unchanged (no rewrite, no restart); a tunnel removed from the profile has its unit stopped and removed and its key kept.
- 673c07f: `provision.sh swap`: a swap file for small server boxes, also run first in the full provision run. Profile `SWAP_SIZE` (`auto` = 4G up to 8 GB RAM else 2G, or `2G`/`4096M`, or `off`/`0` to remove what it made), `SWAPPINESS` (default 10) and `SWAP_FILE` (default `/swapfile`). If any other swap is already active it changes nothing and says so. Otherwise it builds the file next to its final name (`fallocate`, `dd` fallback), `mkswap`, renames it into place, adds a single `# ikenga-swap` line to `/etc/fstab` (backed up first, never duplicated) and writes `vm.swappiness` to `/etc/sysctl.d/90-ikenga-swap.conf`. A resize or removal only turns swap off when what is in use fits back in free memory. Refuses a symlinked path, a non-ext4/xfs/f2fs filesystem (btrfs, tmpfs, NFS...), a file that already exists unmanaged, and anything that would leave under 10% of the disk free.
- 391cb73: `provision.sh tunnels`: a tunnel's local end (`127.0.0.1:<port>`) was reachable by every account on the box, and while the tunnel was down any account could bind the port and receive the backup job's connection, login included. Two fixes. (1) **Port lock**: for each tunnel port an nftables table of its own, `inet ikenga_tunnels` (loaded at boot by `ikenga-tunnel-lock.service`; ufw cannot match on the user and `ufw --force reset` never touches it), accepts `tcp dport <port>` on `127.0.0.1` and `::1` from root and the new profile key `TUNNEL_ALLOW_USERS` (default: the backup user when `BACKUPS_ENABLED=1`, else root only) and rejects everything else, including sockets with no owner (an `AF_SMC` socket slips past a `skuid !=` reject, so the rules are allow-then-reject; the `smc` modules are also blacklisted through `/etc/modprobe.d/ikenga-no-smc.conf` while the lock is on, and a module that is already loaded is reported, not unloaded). Tunnels `Require` the lock through a drop-in, so it fails closed; a rerun reports `no changes`, repairs drift (deleted table or rule, extra accept rule, reordered rule), refuses a symlinked lock directory, and a dry run gives the same unknown-user refusal as the real run, and a tunnel removed from the profile loses its rules. (2) **`require_auth`**: nft cannot stop a `bind()` (and `ip_local_reserved_ports` does not stop an explicit one), so the backup job now pins authentication: `run-backup.sh` accepts `require_auth` in the connection string and a per-database `"require_auth"` in `BACKUP_CONFIG` (`PGREQUIREAUTH` in the `pg_dump` environment; `false` opts out), defaulting to `scram-sha-256` for any database whose connection string points at loopback on one of the box's tunnel ports. A fake server then gets no password and cannot feed a forged dump; the run reports the new status kind `auth-refused`. New container suite `test-portlock-container.sh` (real systemd and nf_tables, a real restart, squatting against a fake Postgres through the real job).
- 27c0ace: Server health for browser sessions. Admins (the T1 admin, or the T0 owner) get a "Server health" card in Settings > About: memory, swap, memory/CPU/IO pressure, disk, load, the backup job's per-database status, the state of the backup timers and database tunnels, and per-account terminal and `claude` process counts, with amber/red checks (memory < 15% available or tight with no swap, disk < 10% free, memory pressure avg60 > 10, any failed backup, timer or tunnel). It is served by the new admin-only `server_health` RPC (cached ~5 s, bounded, every field optional). Every browser viewer also gets a connection indicator: the round trip to the server as median and jitter ("340 ms ± 85") on the Health page and in the status bar, amber past 150 ms and red past 300 ms, measured with a tiny ping/pong on the events socket and paused while the tab is hidden. The desktop shows neither.

### Patch Changes

- f9362f0: Serve authenticated HTML, audio, and video viewer previews on the daemon (`/__viewer/<token>/…`) with Range requests, a `sandbox` CSP (no `allow-same-origin`), and bridge injection. The file served is the exact canonical path that passed the symlink, allowlist and reserved-directory checks (never re-resolved from a URI), mounts expire when idle, and under multi-user mode the broker routes the token's principal to its already-running child without a session and never launches one. In browser sessions previews are in-app only: "Open in browser" / "Copy viewer URL" stay hidden, and the viewer mount is stopped (`viewer_stop`) when the preview pane unmounts or switches file.
- 68a4095: Close the viewer-mount widening hole, in browser sessions and in the desktop app. The preview root is computed from the page's own `../` references, so a hostile HTML file could widen it to the whole home and `fetch()` credentials out of it. `viewer_serve` now takes the page being previewed (`filePath`) and refuses, with an error rather than a silent clamp, any root above that page's project root from the host's own project registry (or, for a page in no project, above its own directory). When that bound is the home directory, an ancestor of it, or `/` (a page straight in `~`, or in a project rooted at the home), the mount is single-file: only the previewed page is served and every other path under it is a 404, so the preview still works but cannot read anything else. Every viewer request also refuses credential paths with a plain 404, in any mount: any path component named `.ssh`, `.claude`, `.aws`, `.gnupg`, `.config`, `.netrc`, `.git-credentials`, `.docker`, `.kube`, `.env` or `.env.*`, and `id_rsa`/`id_ed25519`-style private keys. The desktop viewer server now resolves files to a canonical path inside the mount before serving them, so a symlink that leaves the mount root is a 404 there too. The preview pane clamps its request to the project root, so pages that reach shared assets inside the project keep working. Both viewer CSPs (daemon `/__viewer` and the desktop viewer server) no longer allow `https:` for `img-src` and `media-src`, which closes the remaining channel for sending what a page read to an outside host.

## 0.24.1

### Patch Changes

- 18898e4: macOS and Windows desktop builds compile again: the T1 audit reconcile loop (`access::audit::child::spawn`) is Linux-only, like the broker it serves. Same contents as 0.24.0, whose desktop builds failed.

## 0.24.0

### Minor Changes

- 3664127: `provision.sh backups`: Postgres backups as hardened system jobs on a server box — a dedicated `ikenga-backup` user (connection strings from a reserved `backup` secrets scope, GCS service-account key), `pg_dump` 17 from PGDG and `gcloud storage`, per-schedule systemd timers (4-hourly / daily / weekly, UTC), dump → verify → upload to `gs://<bucket>/<db>/<YYYY>/<MM>/`, and a secret-free `status.json` for alerting. Root never follows or writes through a path the backup user controls; disabling removes timers, connection strings and cached credentials.

### Patch Changes

- b35c077: Pkg capability refusals now follow `@ikenga/contract` 0.23.0: every confirmed denial on a `host.*` verb carries `reason: 'scope-denied'`, and a check the shell couldn't run carries `reason: 'check-unavailable'`, so pkgs can map either to its RPC code with `hostRefusalCode()` instead of matching message text. Message text is unchanged.
- 8fa53fc: Permission asks from a terminal on a server now show up where the desktop's do. When a Claude terminal on an Ikenga server holds a tool call for approval, the server records the same notification the desktop does, so the bell, the Companion cards, the home "Waiting on you" tile and Web Push all see it, and answering Allow or Deny from any of them in a browser answers that very request, once. The notification closes itself when the ask is answered, times out (denied), its terminal exits, or the hook gives up, so a dead ask is never left looking pending. On a shared server each person's asks live in their own account: nobody else sees or can answer them, and a project member can only answer asks that belong to the project they were invited to.

  Each of those outcomes is also recorded in the access audit log, best effort: who allowed or denied the ask, or that the server denied it on a timeout, or that the terminal ended or the hook gave up with the ask still waiting. A decision that did not take effect is never recorded as one. On a multi-account server each account's process hands its audit records to the server's main process, which writes them; if that process stops before the hand-off, that one record is lost.
- e9e774e: Server provisioning now keeps the agent CLIs current. `provision.sh` installs a daily `ikenga-agent-cli-update.timer` that runs `npm install -g <pkg>@latest` as root for each npm-installed CLI in the profile's `AGENT_CLIS` (claude, codex, opencode, pi). They are installed system-wide, so a person's own `claude` could not self-update and showed "Auto-update failed" in every terminal. Existing servers can add it with `provision.sh install-agent-cli-updates`.
- 994e250: Remote small fixes:
  - Ngwa Health trust card: shows "not available on this server" in the subtitle when trust sources are unserved on the daemon, instead of "unsigned".
  - Ngwa Store: Install and Update buttons in browser remote sessions now honestly state "Not available on this server yet" (via `NOT_AVAILABLE_ON_SERVER_YET`) when actions are unavailable.
  - Terminal hooks: `term_hooks_statusline_snapshot` on a daemon without `--data-dir` reports an honest reason why it is unavailable, which is displayed in CostHud.
  - Artifact comments routing: migration 0071 widens the `artifact_comments.sink` CHECK constraint to allow `'clipboard'` and `'chi'`, preventing routing audit failures after delivery on desktop and daemon.
- 5befed6: Honest failure states: a check that couldn't run no longer shows up as a confident "no".
  - Settings › Engines: if your saved custom shells can't be read, Ikenga says so and pauses adding/removing them, instead of showing none and then overwriting the saved list on the next add. If the saved value is corrupt (rather than temporarily unreadable), "Reset custom shells" copies it to a backup setting (`terminal.custom_shell_profiles.corrupt-<time>`), then starts an empty list so you can add shells again; it reads the value again first and leaves it alone if it has been fixed in the meantime. The "Resume terminals on start" setting shows a read error instead of an unchecked box. If your default shell or custom shells can't be read, Settings and the new-tab menu say which shell is being used as a fallback instead of silently opening a different one.
  - Explorer: Todos, Automations and Sessions show a short error row with the reason when their data can't be loaded, instead of an empty state. A package whose manifest can't be read is listed as unreadable, and an unreadable saved terminal list pauses saving (with a workspace banner) until you choose Resume saving, so it isn't overwritten. Resume saving first copies the unreadable list to `terminal.tabs.unreadable-<time>` next to it and tells you where; if that copy can't be made, saving stays paused. If the list reads fine by the time you press Resume saving (the first read only failed briefly), its terminals are restored instead.
  - Chi target picker: when engine detection fails it says "Couldn't check installed engines" with a Retry, instead of "No engine installed". The signed-out copy no longer guesses the cause.
  - Onboarding: an engine whose sign-in check was inconclusive shows "sign-in unknown" with the reason.
  - Pkg iframes: when the shell can't read a pkg's manifest to check a capability, the call is still refused but reports `reason: "check-unavailable"` instead of "pkg lacks the capability". Denials are unchanged.
  - Remote pairing: a temporarily unavailable sign-in check on the computer is its own outcome, not "This browser didn't keep the pairing". If the cookie check gets an unexpected answer (for example a proxy's 502), pairing is still allowed, but the page shows "couldn't confirm the pairing cookie" with the reason and waits for you to click "Open your workspace" instead of continuing on its own.

## 0.23.0

### Minor Changes

- 33d6d31: Multi-user servers (T1):
  - **Per-account secrets reach everything an account runs.** The server loads each account's `/etc/ikenga/secrets/<account>.env` into that account's sessions, so its terminals, Chi runs, engine CLIs and package sidecars see its secrets — and only its own. The file must be root-owned and group-owned by the account; dangerous names (`LD_*`, `PATH`, `IKENGA_*`, …) are refused.
  - **`provision.sh sync-accounts`:** shared project downloads (one root-owned, read-only mirror per project; each account gets its own clone on its own branch, sharing objects on disk) and one root-only, scoped secrets file (`everyone` / `agents` / a named account) that hands each account only what it may have.

## 0.22.0

### Minor Changes

- b3c057d: WSL network health. Before a WSL terminal or agent launches, and when a WSL session prints a network error such as `EAI_AGAIN`, Ikenga checks whether WSL can reach the network. The check results are cached for 30 seconds, and nothing polls in the background. When the network is broken, the check names the cause, including a failed mirrored-networking setup (for example `0x8007054f`) read from the Windows event log. The affected terminal pane shows a banner, one notification is raised for each problem episode, and Settings › Engines gains a "WSL health" row. The notification uses a new **system** kind for environment problems, which you can mute on its own from the notification menu. If the problem changes during an episode (for example from no network to WSL not starting), the existing notification is updated in place without a second toast. Each surface offers the fitting fix:
  - **Repair DNS** rewrites `/etc/resolv.conf` and backs up the old file first.
  - **Restart WSL networking** opens a single administrator prompt, then shuts WSL down and restarts the Host Network Service.
  - **Switch to NAT** first explains the trade-off for LAN and Tailscale access. It backs up `.wslconfig` with a timestamp, sets `networkingMode=nat` without disturbing other lines, and keeps the file's encoding.

  After a fix that restarts WSL, Ikenga reopens the WSL sessions it closed and resumes their Claude conversations.

### Patch Changes

- 3514bd6: Claude terminals on the server now feed the browser's cost HUD and permission inbox. A `claude` launched in a browser terminal is handed the same hook and statusline settings the desktop gives it, wired to the server itself with a secret of its own per terminal (never the server token, and never visible in the process list), so the HUD shows real model, context and cost figures and the permission inbox sees Claude's asks. "Hold PreToolUse" works in the browser: Approve and Deny answer the waiting hook, once, and an unanswered ask is denied after 30 seconds, exactly as on the desktop. A server with no data folder says "Not available on this server" instead of leaving the HUD listening forever. The tool-call feed is not part of this change.
- cf958d5: Faster start in the browser app: icons that pkgs, pins and actions name (for example `layout-dashboard`) now load from one deferred file instead of about 1,700 separate ones. The browser app used to fetch nearly all of them before first paint. Every icon name still works, and the desktop app is unchanged apart from fewer files.
- 1f61833: Onboarding's offline-engine install now names two failures plainly: a registry index whose signature check failed ("couldn't be verified … so nothing was installed"), and a bare browser network failure ("the registry couldn't be reached"), instead of passing through raw error text.
- a4db149: The Update side panel scrolls again: long release notes were clipped at the bottom of the window with no way to reach the rest (or the buttons below them).
- 14b02f2: WSL detection and launches are more accurate on Windows. When WSL can't be asked (it's down, has no distro, or hangs), a Chi run now fails with "WSL unavailable: <reason>" instead of telling you to install a CLI you already have, and agent detection skips that agent for the scan instead of reporting it as missing. A wedged `wsl.exe` no longer hangs detection or run start: every WSL probe has a timeout sized for a cold start. Agents are now probed concurrently. Chi runs, detection and sign-in checks use the WSL distribution set in Settings › Engines, as terminals already did. A project that lives inside WSL (`\\wsl.localhost\…`) no longer fails to start with "The directory name is invalid", and its run starts in the distro that path names. A WSL Codex run no longer guesses a `/mnt/<drive>` path for its working directory. WSL credential checks look only in the home of the user the CLI runs as, in the distro it runs in, so a stale credential in another user's home or another distro no longer counts as signed in. They skip Docker Desktop's distros and report an unreadable or empty WSL share as unknown instead of "not signed in". The terminal menu no longer offers a "WSL (Default)" profile when no distro is installed or `wsl.exe` fails, and it hides Docker Desktop's distros. Seats now check whether an engine is installed on Windows. A WSL that doesn't answer is asked again at most every 30 seconds, so the seat list doesn't stall on it. "Run … login" for a WSL-only engine now runs inside WSL.
- 8281e8f: The onboarding preflight and the Claude store now name the real cause when a check fails. The secrets row tells a damaged secrets index, a locked vault, a vault with no passphrase set up yet, a locked or unreachable keychain, a missing keychain backend and a store disabled at startup apart, each with its own fix, instead of always saying "unlock the keychain". When the free-space check can't match the app-data folder to a volume, it says it couldn't tell (a warning) instead of reporting 0 GB free and failing. Installing from the Claude store with a missing (or non-folder) working directory now says so rather than claiming `git` or `npx` isn't installed.
- 047c95b: When WSL can't be asked, engine detection now says so instead of reporting the engine as missing. The onboarding engine step and Settings › Engines show one "WSL unavailable — <reason>" notice above the engine list (the reason from the first affected engine, with a hint to check that WSL starts), and each affected engine carries only a short dimmed "WSL unavailable" chip; Ngwa's Health › Engines panel and the Companion target picker say "WSL unavailable" too, rather than "Not on PATH" or "not installed". Such an engine can't be picked in onboarding and no longer counts toward "no engine installed". Your default engine stays available in the Companion target picker, tagged "WSL unavailable", so a run on it fails with the WSL reason instead of the engine disappearing; other unchecked engines aren't offered. Detection results gain an optional `unavailable: { kind, reason }` field; it is omitted for every engine that was checked, so older consumers see the same shape as before.
- cbefdc2: Chi runs on an engine that lives inside WSL now check WSL's network before they start. If WSL has no network, can't resolve names, or answers with an error, the run fails at once with "Can't start the engine in WSL — <cause>" instead of launching an engine that can't sign in, and the same WSL health notification the terminal raises appears with its fixes (once per problem, not once per run). The check reuses a result from the last 30 seconds, waits at most 20 seconds, and engines installed on Windows itself are never checked. The run still starts when the check can't tell: when Windows itself is offline, when the check runs out of time, or when `wsl.exe` only timed out (it had just answered the engine lookup).

  A persistent Chi run of an engine installed only inside WSL no longer goes to the detached runner, which launches engines from the Windows PATH and can't start it: it runs in-process instead (through WSL, with the same pre-run check) and its result carries the warning "<engine> is installed only inside WSL, which persistent runs don't support yet. This run will NOT survive quitting the app." A persistent run whose engine can't start at all now fails at once with the reason.

## 0.21.3

### Patch Changes

- c0e9418: Live updates now reach the browser. A remote (browser) session used to receive no server events at all, so notifications, the approve gate, settings and the active project only refreshed when something re-fetched them. The server now has an authenticated `/ws/events` channel, and the browser's event listeners use it. The server publishes the same events the desktop app does for settings changes (`settings://changed`), project switches (`projects:active-changed`), actions and keybindings writes and trust changes (`actions://changed`), notifications (`notifications://changed`, with the muted flag), the approve gate (`pa-action-paused` / `-committed` / `-retried` / `-rejected`) and seats (`seats://changed`). Each event goes only to sockets whose access level can read that state. On a multi-user server, each person only receives events about their own workspace. Events the server has no source for, such as the hooks bus, the statusline HUD and runtime downloads, are noted once in the browser console and no longer warn on every subscription.

## 0.21.2

### Patch Changes

- 1daa56e: Browser sessions now get five things that were desktop-only: the title-row git branch chip and the Explorer's git-status badges (`pkg_sidecar_call`), project and personal shell actions (`action_exec`), pin routing to a terminal, Chi or the clipboard (`comment_route`), the schedule table's "Run now" (`agent_ops_run_now`), and pkg settings edits (`pkg_settings_set`). On a multi-user server each of these runs as the signed-in person and stays inside their own files. A sidecar runs only from its own pkg's folder. An action or pin runs only in a folder the server's allowlist covers. "Run now" fires only your own jobs, through your own agent-ops daemon. Settings writes go to your own database, and only for keys the pkg declares. Enabling, uninstalling or restarting a pkg is still desktop-only, because the server has no pkg kernel.
- 2aacb83: Remote daemon: serve Ngwa (`ngwa_snapshot`, `pkg_health_scan`, `pkg_trust_list`). What the daemon cannot evaluate — trust, pkg runtime, usage, install records — reads "Not available on this server" instead of empty or healthy. The Store no longer blames the registry for a snapshot failure, and the Create tab's hardcoded "live" label is gone.
- aff7984: Chi seats now work in a browser connected to `ikenga-server`. The seat rail no longer shows a permanent error, and you can create, rename, clear, remove, hold and release seats. Dispatching to a seat resumes or fills it with a headless Chi run on the server, and a text queued behind a running turn is sent when that turn ends.

  Under multi-user (T1) servers, each person sees and changes only their own seats. Things the server can't do are labelled as such rather than failing silently:
  - Terminal sessions can't be seated on a server. A seat there runs headless Chi runs instead.
  - `openrouter` seats need the desktop app.
  - An engine missing from the server reads "not installed on this server".

  The seat roster also refreshes after your own changes without needing live events.
- e8ff6fd: Browser sessions on a headless server stop offering or claiming what the server cannot do. Native-webview pkgs and the webview "Clear session" control, "Open in browser" / "Copy viewer URL", and the Backup export/restore controls are hidden or read "Not available on this server yet"; HTML, audio and video panes say "Preview not available in the browser yet" instead of a broken localhost frame; package install and update buttons (Store, update sheet, banners, onboarding) are disabled before the click, and the onboarding Done step now counts only installs that actually succeeded and lists the ones that did not (the offline-engine failure names its real cause instead of blaming the registry). The statusline HUD says telemetry isn't available in the browser, Claude-config queries refetch on window focus in place of live watcher events, and "Run now" (Automations), the webview "Clear session" action and the pin composer surface their failures instead of swallowing them.
- e7e8e9e: Browser sessions: the address bar follows the focused pane (in-pane links included), deep links open in the focused pane on load, and a restored terminal no longer steals focus from a deep-linked route.
- 6ba9aa7: Browser sessions can now open folders. On a multi-user (T1) server each person's folder list starts with their home folder: new accounts get it on first sign-in, and existing accounts with an empty list get it too, while a list someone emptied on purpose stays empty. People can add, remove and reset their own folders under Settings → Storage → "Folders you can open", and admins can change anyone's list by username. A single-user (T0) server keeps an empty list until the owner adds a folder, which now also works from the browser. The folder picker no longer falls back to the server's working directory or saves `.` as a project. With no folders it offers "Add a folder", or tells people who to ask when they can't add one themselves.

## 0.21.1

### Patch Changes

- 989b358: Engine detection and Chi runs no longer mistake an infrastructure failure for a verdict. An auth probe that couldn't run (timeout, spawn failure, WSL down, no network) now reports sign-in as unknown instead of "not signed in", so the engine stays in the Chi target picker. A failed run's error names the cause found in the engine's stderr — e.g. "network unreachable from the engine (EAI_AGAIN)" or "WSL failed to start" — without exposing the raw stderr. WSL CLI detection now tolerates login-shell banners printed before `which` output.
- 322ab13: Release build: pin `@codemirror/language` below 6.13.0, whose missing `@codemirror/streamparser` dependency broke the v0.21.0 desktop builds. Same contents as 0.21.0.

## 0.21.0

### Minor Changes

- 6ef1436: Remote server and browser:
  - **In-app server updates:** admins see when a new stable server release is available (banner + Settings › Server) and can update from the browser, with the open-terminal count and a health check with rollback (notify-only by default).
  - **Installable app + push:** the browser client is an installable PWA (cached shell, live data) with push notifications for permission requests, finished/failed runs, available updates (admins) and invites/pairing.
  - **Phone dispatch** sends only to agent CLIs or as a Chi follow-up, never into a plain shell.
  - **Clipboard and terminal in the browser:** copy works on plain-HTTP origins or says it couldn't; the paste hint shows the real paste key; the terminal right-click menu no longer closes the moment it opens; Ctrl+Shift+C no longer opens DevTools; OSC 52 copies offer a Copy button when blocked.
  - **Browser parity:** browser-reserved shortcuts get alternatives and file drops are handled; "Open in default app" downloads instead of opening a junk tab; notifications are requested from a click and fall back to a toast (no more phone crash); the app menu shows only what works; pkg links and downloads go through the host; the VS Code keybindings import reads a local file; a shared `toast()` utility.

### Patch Changes

- 05c1bb5: Server releases: `min_upgrade_from` defaults to 0.19.4 (the first release with server tarballs) instead of the release itself, which blocked every `provision.sh upgrade`; `provision.sh` refuses to install an older `VERSION` over a newer server unless `--allow-downgrade` is passed.

## 0.20.1

### Patch Changes

- 505ead6: Windows: resolve extensionless native sidecar bins to their .exe, and resolve `npx` to its .cmd shim for skill installs.
- a7680a0: Fix Windows "not a valid Win32 application" (os error 193) when starting pkg sidecars that declare a .js bin (e.g. Meetings recording): run them through the bundled Bun.
- 1e650ca: Browser sessions on ikenga-server stop the endless failing iyke log/network pushes, pick the server transport before sign-in, no longer call the desktop terminal-attach commands on reattach, and no longer claim "Ikenga is up to date" on Settings › About. Markdown path links no longer raise unhandled errors or resolve relative paths against the server's working directory, and the onboarding footer's "Enter your Obi" now opens the workspace.

## 0.20.0

### Minor Changes

- 756b921: Claude sessions can now be launched with a role, extra system prompt text and plugin folders. A chat or terminal session given the `chi` or `pane` role starts on Claude Sonnet 5.5, and a `plan` session starts on Claude Opus 5.5, unless a model is chosen explicitly. `appendSystemPrompt` is passed to Claude Code as `--append-system-prompt`, and `pluginDirs` reaches it as `CLAUDE_CODE_PLUGIN_DIRS`. Sessions that set none of these launch exactly as before. The model ids and prices come from a copy of the `@ikenga/contract` model catalog. The built-in Claude Code engine's default model setting is now `claude-sonnet-5-5`, and stale model names in the agent editors and Mission Control are updated.
- 4347de2: Claude sessions now launch on the model for their role when no model is chosen. Claude terminals and Claude seats are `pane` sessions and start on Claude Sonnet 5.5. A new "Claude terminal (plan)" entry in the new-tab menu starts a `plan` session on Claude Opus 5.5.

  **Behaviour change:** Chi runs on Claude Code (`iyke chi run`, pinned and persistent runs) used to start on Claude Code's own default model. They now start on Claude Sonnet 5.5, the catalog default for Chi. A model passed with `--model` still wins, and other engines are unchanged.

### Patch Changes

- eadc23d: Fix secrets and env-vault writes on macOS: the symlink guard no longer refuses root-owned OS links such as `/var` and `/tmp`, so the env vault under `$TMPDIR` publishes again instead of latching the deny state. User-owned links are still refused.

## 0.19.4

### Patch Changes

- f626f56: Release builds sign and attach the server tarballs.

## 0.19.3

### Patch Changes

- 9159f71: Release builds now attach the server tarballs correctly.

## 0.19.2

### Patch Changes

- e52aafd: Installed apps such as Studio, Tasks and Sales now open in the remote browser client. The server reports app views and rail entries, answers the app trust and badge calls, and lets the browser load an app's own files with a short-lived cookie that only works under `/pkgs` and never contains the server token. App features that run local processes (sidecars, MCP tools, host fetch) report that they aren't available in the browser yet.
- 4ed6dc4: Pin the engine icon library to a release that matches the pinned UI kit, so a fresh install no longer pulls an incompatible newer version and breaks the build.
- 9187a09: Add `secrets rotate-kek` subcommand to rotate the secrets key-encryption key on multi-user servers.
- 4963356: `ikenga-server` gains a `supervise` subcommand for hosts without systemd, such as a container. Run `ikenga-server supervise -- <server flags>` as the container's entrypoint: the server becomes its child and is started again whenever it exits, and `SIGHUP` restarts it on purpose. Detached agent runs are never signalled, so they survive a server crash or restart the way they already do under the systemd unit, and the server picks their status back up when it returns. The supervisor also reaps orphaned processes, so a finished run never lingers as a zombie. `SIGTERM` stops the server and then the supervisor. Stopping the whole container still ends every run inside it. An end-to-end test covers a crash, a requested restart, the reap and a clean stop.
- cd25a7d: Installing from the Store now shows what is happening: the Install button turns into a progress row that names each step (downloading, verifying, extracting, installing dependencies, registering, starting services) with a bar, and you can cancel before the app registers. Several installs, and Update all, each show their own progress. When an install fails you get a short explanation with a next step, such as running out of disk space or a network problem, plus Retry and a "Show details" view with the cleaned-up log and the npm log path. A failed install no longer leaves a half-installed folder behind. Apps that ask to be pinned on install now appear on the rail again.

## 0.19.1

### Patch Changes

- cb55ecd: Apps the registry holds back no longer appear when you browse or search the store. The store was ignoring the registry's hidden flag; it now honours it, and anything you already installed keeps working and still gets updates. The first-run setup also lists only apps that exist in the registry: Tasks is selected by default, Sales is listed but off, and the Files, Mail, Outbound and Content entries are gone. Tasks and Sales are now described as local-only, with the current version and no cloud connector required.
- 35c26a1: People and Secrets now explain that sharing, and your own secrets store, need a multi-user server.
- 34a921d: Clearer names across the app: the rail tips now call Ngwa "your store" and Chi "your agent companion", the Artifact grid is named consistently, the install screen says "Approved" instead of "Trusted", the personal scope reads "Personal" in the Store and Secrets, the first run and Settings say "engine" where they mean the engine, the Gemini filter is gone from the Ngwa engine facet, and the most visible "package" wording now says app or extension.

## 0.19.0

### Minor Changes

- 88024bc: **Phase 7 Part B: people, devices and access.** One Ikenga can now be shared safely, with your own phone or laptop and with the people you work with.
  - **Accounts on an Ikenga server (T1).** A server can hold several local accounts. Each person signs in with a username and password, and a broker runs their workspace as that person, never as anyone else. Signing out, changing a password or revoking sessions closes that person's live connections.
  - **Device pairing.** Pair a phone or laptop with a short code (or its QR). Both screens show the same four-word fingerprint, and you confirm on this machine before the device is let in. **Settings → Devices** lists every paired device with where and when it was last seen.
  - **Per-device capabilities.** Each device has its own level (View only, View + dispatch, Dispatch + approve, or Full). Change it or revoke the device at any time; a revoke takes effect at once. A paired device below Full opens a compact remote client: sessions, the permission inbox and a dispatch bar.
  - **Permission routing.** Choose whether a permission ask may be answered on **this device only** or on any paired device, always capped by that device's level. In a shared project, asks that need the Owner go to the Owner, and asks about secrets always do.
  - **Members, roles and invites.** On a T1 server, Owners and Operators invite people with **Share kola**: a single-use, expiring invite that fixes the role (Owner, Operator, Reviewer or Guest) and what is shared. **Members** lists people, roles and pending invites; **Policies** shows what each role can do. On a single machine you remain the only member.
  - **Your secrets stay yours.** On a T1 server each person has their own secret store, sealed under a key the server holds, so one member cannot read another's.
  - **An audit log you can check.** Sign-ins, pairings, grants, revokes, role changes, approvals and dispatches are recorded in a hash-chained log. **Settings → Audit** filters and searches it, verifies the chain, exports it and reseals it after a repair; `ikenga-server audit verify|export|reseal` does the same from the command line.
  - **The People surface (D-05).** Profile, Devices, Members, Policies and Audit share one layout with a Personal / Project scope switch, a visible keyboard focus ring on every control, and light and dark modes.

### Patch Changes

- 5d850f9: Docs: record remote-access Round 16 amendments to the G-PRINCIPAL contract (G-ACCESS shares, pairing, invites).
- 192e522: Move the Tauri command registry out of lib.rs into commands/registry.rs (WP-19 final slice, part A); no behaviour change.
- 052d397: ikenga-server: T1 local accounts groundwork (WP-20 slice 1) — UUIDv7 principal ids and the full `Principal`, the operator root and `operator/accounts.db` (set-keyed migrations, `auth_events`), argon2id passwords with a login verifier and backoff, the provisioning core (uid allocator, useradd or built-in /etc writer, `create_in` guard) and `ikenga-server accounts create|passwd|disable|enable|revoke-sessions|list`.
- 8418bd0: ikenga-server: T1 executor (per-principal setuid spawns with verified drop, env floor, degraded latch), the real T1 boot probe and `ikenga-server probe --executor-tier t1`, and the uid-wide kill on `accounts disable` (WP-20 slice 2).
- a92d573: WP-20 slice 3: the T1 broker — session cookie auth (/auth/*), one setuid ikenga-server child per principal behind an HTTP/WS reverse proxy, and live WebSocket revocation (4401) on logout, password change and CLI epoch bumps.
- 853dd4d: WP-20 slice 4: T1 browser sign-in (username/password, cookie-only transport), `ikenga-server accounts adopt-t0` to migrate a T0 install into a principal, and a T1 systemd unit that keeps detached chi-runners alive across restarts.
- 44a8e33: Per-principal secret store for T1 (WP-21): each principal's own secrets, sealed under a key the broker derives from a root-held KEK (`operator/secrets-kek`, back it up), layered over the IKENGA_SECRET_* operator default. T0 is unchanged, including its secrets lock-state answers, so Settings → Secrets stays read-only there. A lost KEK is never re-minted over existing stores: the launch fails with "restore operator/secrets-kek from backup". A principal's secret values are capped at 64 KiB each and 8 MiB per store; a write past either is refused with nothing written.
- f770245: G-ACCESS skeleton (WP-74a): capability vocabulary + generated types, the access store and its migration set, device records with revoke/tier-change socket closing, the hash-chained audit core, the T1 broker hook fills, and every Part B command registered skeleton-first.
- 46a3cd6: G-ACCESS WP-74b: device pairing and the remote client. A short code (10-minute expiry, QR included) drives a SPAKE2 handshake (Rust `spake2 =0.4.0` on the host, a `@noble/curves` port in the browser, shared test vectors); both sides show a 4-word fingerprint phrase (EFF Large Wordlist) and the host confirms on a full-window `pair-confirm` before a per-device grant is issued as an HttpOnly cookie. Attempts are throttled per address and per host. Settings › Devices lists paired devices with capability tiers and immediate revoke; a paired device below `full` boots into the 390 px `/remote` client (sessions, permission inbox, dispatch bar); the re-auth overlay gains "Pair this device".
- e9c1f50: Remote permission routing (WP-75, G-ACCESS §5): the per-principal "this device only" / "any paired device" preference capped by each device's grant, the sensitive-ask classifier and the §5.4 who-may-decide algorithm (Owner escalation in shares, secret-material asks always to the Owner, members never persist rules), one `permission_decide` core for hook and ACP asks (desktop in-process, daemon over the relay), the T0 desktop → daemon ask relay so a paired device can answer the desktop's asks, attribution on permission rows, the remote inbox's read-only states, and the Ngwa trust sheet's operator-policy split on T1.
- 706f8b2: G-ACCESS WP-76: members, roles, invites ("Share kola") and sharing on a T1 server. Owners and Operators issue single-use, expiring invites with role and scope fixed at issue; accepting one adds the membership — or, only when the issuer is an admin (or the server runs with `--member-invites-create-accounts`), creates the account through the provisioning core in the same transaction. The broker routes a share request into the Owner's workspace capped by role ∩ device tier; the Owner's workspace confines it to the project (or one artifact), filters lists, strips cost figures for Reviewers and never injects vault secrets. Settings › People gains Members (people, roles, Remove with Undo, pending invites, "Shared with you") and Policies (the role matrix backed by data, "Require Owner approval", spend cap shown but not enforced). On a T1 server the sign-in screen is restyled with "Pair this device with a code", Profile gains the Account block (username, principal id, change password, sign out), and Settings › Secrets shows whose vault it is. The desktop keeps its single-owner view.
- 3fdafb0: G-ACCESS audit log (WP-77): the Audit tab (filters, search, export, degraded banner and reseal), `access_audit_list` / `_verify` / `_export` / `_record_local` / `_reseal`, the reseal-aware boot verify, `auth_events` absorbed into the chain (`access/0002`), `dispatch.sent` on remote Prompt/Write frames, app-lock and vault rows from the desktop, and `ikenga-server audit verify|export|reseal`.
- ef7b3df: Part B follow-ups (WP-78a): the T0 daemon's permission routing shares the server's one `ikenga.db` writer; refused hook decisions are shown, never presented as answered, and the no-row hook fallback fails closed without a routing runtime; a desktop restarted after a crash reports its orphaned asks so the daemon retracts an unapplied `permission.decided`; the T1 broker audits `routing_refused` decisions; the notification popover shows why a routed-away ask has no Allow / Deny; `--max-accounts` caps every account-creation path (CLI and bootstrap included); `secrets_default_names` tells your own bare keys from operator-default overrides; `share.artifact_viewed` is written for Guest and artifact-scope reads; WebSocket closes 4401 / 4403 route to sign-in and "access changed"; and secrets-declaring pkgs' MCP servers feed the sensitive-ask classifier.
- 1eec301: People, devices and access (D-05) design sweep: D-05's type scale and muted sub-lines now apply (the size utilities were compiling to colours), every control shows a 2px solid focus outline, light-mode button edges use the border token, danger buttons and the capability / role pills match the design, the pair confirm takes and keeps keyboard focus, People's header drops "Open file" and the iyke line, and a paired phone below Full gets a working transport in `/remote`.
- c4eea63: People, devices and access: the keyboard focus ring on the Personal / Project scope switch is no longer cut off by the switch's rounded edge; it now shows in full, in light and dark mode.

## 0.18.6

### Patch Changes

- 9c7f0ae: Clicking a package row in the Explorer's "Ngwa · project" section now opens that package's Ngwa item detail page instead of a package UI route — fixing a "No such package route" error for engines, skills, and MCP-only packages that have no UI of their own.
- 3f7436d: The Explorer's "Ngwa · project" section now lists the active project's full mix of Ngwa items (skills, agents, hooks, MCP servers, workflows and pkgs) from the Ngwa snapshot, each with a kind icon and label, instead of only kernel pkg rows — matching locked design D-01. It falls back to the previous kernel-pkg list while the snapshot's cold scan is still running, and its Explorer row-count badge now hides at zero like the other sections.
- e2dadd5: Pane tabs for an installed pkg or an ngwa item (skill/agent) now show their real name ("Studio") instead of the title-cased pkg id ("Com.Ikenga.Studio") — the same fix applies to the single-tab address bar and the ⌘K switcher.
- 8cc0c8f: Package installs no longer leave scratch files behind in the pkgs folder. Each registry install now names its downloaded tarball after the full package id (previously every `com.ikenga.*` install shared one `.staging-com.ikenga.tgz`), and on startup the shell cleans up staging folders, tarballs and backups left by an install that was interrupted by a crash or restart, restoring the previous version of a package if the update died before the new one was put in place.
- 6b38a4d: Packages bound to the Default project now count as personal, so they stay loaded whichever project is active. Before this, every package on an existing install was stamped with the Default project on each start, and switching to any other project parked all of them, built-in packages included. A migration clears the existing Default stamps, the start-up backfill no longer re-stamps packages, and installs or scope changes that target the Default project are stored as personal. With Default active, the Store's install button now reads "Install to personal", and Default no longer appears as a separate install target.
- 7c17836: An installed package's recorded version now stays in step with the version the shell shows. Hot-reloading a dev package, or starting the shell after a package's manifest changed on disk, now updates the stored install record too, so it no longer reports an old version (for example 0.6.0 while the Explorer shows 0.8.0).
- aa79e85: The status bar's middle Ngwa group now labels its install count "N pkgs" (singular "1 pkg") instead of "N installed", because it only ever counted the pkg kernel's installed rows, not the full Ngwa catalogue (skills, agents, hooks, mcp tools, …) the label implied. The Ngwa Installed tab now shows a small muted "· N pkgs" sub-count next to its total, computed by the same shared `selectPkgCount` definition, so the two numbers always agree.

## 0.18.5

### Patch Changes

- 6a18239: Fix the Ngwa **Installed** tab being stuck on "Scanning equipment catalogue…" forever. Building the snapshot called `Kernel::status()` from async code. The settings registry's `snapshot()` reads `pkg_settings` with a blocking `block_on`, so as soon as any installed pkg declared a settings schema (e.g. Meetings 0.2.1), every snapshot panicked with "Cannot start a runtime from within a runtime". The panic affected both the `ngwa_snapshot` command and `GET /iyke/ngwa/snapshot`.
  - Both callers now take the kernel status on the blocking pool.
  - The settings registry reads values safely from any context: no runtime, a multi-thread runtime (`block_in_place`), or a current-thread runtime, where it degrades to schema-only instead of panicking.

## 0.18.4

### Patch Changes

- 0995128: Uninstalling or reinstalling a pkg now stops its running processes first.
  - Uninstall stops the pkg's long-lived MCP server or supervised sidecar and waits for it to exit before it moves the pkg's folder. The wait is bounded. A process that ignores the stop is killed; on Windows its whole process tree is killed. Before this fix, a running process could keep the folder locked, so the uninstall only half-completed and a reinstall then failed with "os error 32".
  - Reinstalling from the registry stops the running copy of the pkg before replacing its folder. The folder move retries briefly. If the folder is still locked, the error now names the holder, for example "a Meetings process is still running (pid N)".
  - A pkg that is parked or uninstalled while its MCP server is still starting is now stopped. Before, it was marked running and left orphaned.
  - Project reconcile never parks a workspace-scoped pkg. It also no longer re-registers a pkg that was freshly installed and is already running.

## 0.18.3

### Patch Changes

- e35b1cf: Ngwa Health now matches its D-02 design, and removing broken pkgs works.
  - The six panels (Violations, Sidecars, Cron, Data, Trust, Engines) grow to fit their rows, and the page scrolls. Panels no longer clip their rows or hide buttons such as "Last backup" and "Reinstall from registry".
  - Violation rows carry their actions inline. A pkg in the pkgs folder that failed to load offers Reinstall from registry (when the registry lists it), Remove… and Hand to Chi.
  - Trust is its own panel.
  - Remove on a folder that failed to load moves it to a recoverable `.uninstalled-…` backup, as uninstall does, instead of deleting it.
  - Remove all covers everything the scan lists, folders included. It rescans afterwards and says exactly what it removed and what is left, and why. It no longer reports "done" while an issue remains.

## 0.18.2

### Patch Changes

- 6004afa: A pkg that is on disk but fails to register at boot (for example a manifest still on `ui.nav`) is no longer invisible. Its rail pins are hidden (not deleted) until it registers again, so the rail never shows a dead icon. Ngwa Health now lists it with the parse error, from `pkg_health_scan`'s new `pkgs_dir_unloadable` and `register_failed` kinds, and offers "Reinstall from registry" (or Remove, which deletes the unloadable folder). The Store row reads "installed · failed to load" with a Reinstall action that goes through the normal consent sheet.
- 23adc9c: Uninstalling a registry or CLI-installed pkg no longer brings it back after a restart. The kernel now moves the pkg's folder under the app's `pkgs` dir to a hidden `.uninstalled-<id>-<time>` backup (kept 7 days, pruned at boot), so boot discovery no longer re-registers it as a local install. Builtin, dev, and out-of-tree local installs are never touched.

## 0.18.1

### Patch Changes

- 4a1ca82: Ngwa Store: an update that asks for new permissions is no longer a dead end. "Update" and "Update all" in the Store, and Update in the Installed tab (detail and context menu), now open the updater's capability review instead of failing — Approve installs that version, Reject skips it. The updates strip reads "N need approval · Review", with real failures shown apart. The Store's install sheets also write out why Install is disabled, with a live consent count ("Tick every consent above first (2 of 6 ticked)").

## 0.18.0

### Minor Changes

- 066c821: **The Store installs git and npx primitives, pinned to what you reviewed (D-02 addendum, Round 57).**
  - **Signed-catalog rows in the Store.** The curated `primitives.json` entries list beside the registry pkgs, with **Source** chips (registry · git · npx) and a `hook` kind. When a catalog entry and a registry pkg share a kind and name, one row shows: the registry row, with an `also: npx` note. A catalog row's sheet shows the **requires** closure before consent, one Share-kola box per dependency that isn't in the catalog, the trust facts, and **Install to \<project\> ▾**.
  - **Add from URL…** beside the search box (and from an empty search, carrying the query): paste a git URL or an `owner/repo` spec, **Resolve** to see the kind, commit, files and closure _before_ anything is written, acknowledge the unsigned source, then install — exactly the commit that was resolved.
  - **Pinned installs.** Catalog entries can now carry a pinned commit (`ref`) and content `hash`. Catalog installs follow the catalog's pin instead of HEAD, and join the Updates strip when the pin moves. An install or update that no longer matches the reviewed commit or content is refused, and nothing is written.
  - **Installed: Update and Remove… for git/npx items.** Update shows `<installed> → <remote>` and confirms before fetching exactly that commit. Remove… is dependents-aware: it lists every link and every item that requires it, then lets you unlink and delete, relink to another copy and delete, or forget the record and keep every file (the item then shows as `local`).
  - **Hooks and MCP servers install from git** (as settings fragments), from the catalog or a URL.
  - Backend: new `oba_resolve_source` dry-run; `oba_install_git` / `oba_install_npx` / `oba_install_with_deps` / `oba_update` accept `expectSha` / `expectHash`; `oba_auto_update_all` takes the catalog pins; git runs with credential prompts disabled (public sources only).

## 0.17.0

### Minor Changes

- 1e2452c: **The Ngwa Store works, and matches its design (D-02).**
  - **Layout:** the install sheet no longer squeezes the result list away (#324), and the **Install ▾** scope menu is a proper popover that closes on Escape or a click outside.
  - **Kinds are right** (#325). The `@ikenga/mcp-*` servers show as **tool**, and embedded and windowed pkgs as **app**. Installed pkgs use the kernel's own kind, so every registry entry now lands under a Kind chip.
  - **Full install sheet** (#326):
    - an overview;
    - the **requires closure** you are about to pull in;
    - **permissions** with one consent checkbox per group; Install stays disabled until every box is ticked;
    - trust and provenance;
    - a sticky "Install to <project>" foot.

    Rows show what each pkg pulls in and asks for, and the manifest is fetched only for the row you open.
  - **Install and Update actually run.** The Store now installs through the same signed-plan registry path as the other install surfaces:
    - one install per closure step;
    - **personal** maps to the workspace scope, **project** to the active project;
    - Update installs the latest version in the pkg's current scope, and holds back if the new version asks for more permissions;
    - lists refresh afterwards.
  - **Installed and item-detail actions work** (#328, D-02 / D-08).
    - **Installed tab:** the detail column and a new row context menu run Disable/Enable, Move…, Copy to…, Update, Open folder, **Remove…** (with confirm) and Hand to Chi.
      - Remove uninstalls a pkg, or removes a skill/agent/command/hook from its scope.
      - Builtin pkgs can't be removed.
    - **Item-detail page:** Open view, Disable/Enable and the ⋯ menu (Open manifest.json, Reveal install path, Reset settings to defaults, Copy as iyke).
    - **Shared code:** Scopes, Installed and item detail now share one action set and one set of confirm dialogs.
    - **Rail:** icons pinned for a pkg are pruned when it is uninstalled.

## 0.16.1

### Patch Changes

- bbfdce6: Pin the `@tauri-apps/plugin-*` npm packages to the minor versions of their Rust crates. The v0.16.0 release build failed on all three platforms with Tauri's version-mismatch check, because the release installs without a frozen lockfile and the `^` ranges resolved to newly published 2.4/2.5/2.8 plugins against 2.3/2.4/2.7 crates.

## 0.16.0

### Minor Changes

- dc77f24: **Phase 7 Part A: Chi seats, and local app lock.** A **seat** is a named, per-project slot for an agent session: `seat:<project>/<name>`, for example `seat:royalti-co/lead`. You dispatch to the seat, not to whichever session happens to hold it. The seat keeps its name, its scratchpad and its address when that session ends.
  - **The seat rail (D-09).** The Companion lists the active project's seats, followed by an "Unseated" group.
    - Selecting a seat targets dispatch to it and scopes the permission, cost and tool-feed panels to it.
    - Each row shows the seat's status (live, idle, running or vacant), its session, a scratchpad line and where it is mounted.
    - Figures an engine doesn't report read "—", with a "not reported by this engine yet" tooltip.
    - **New seat** makes an empty seat, or seats an open or past session. **Remove seat…** asks first and can be undone. **Clear** empties the seat and keeps its scratchpad.
  - **Dispatch to a vacant seat** resumes its last session, then sends, and a toast says so. On an engine that can't resume after a restart (openrouter), the seat is marked "not resumable after restart"; it never silently starts fresh.
  - **Moving a session into a seat** takes it out of any other seat, atomically.
  - **Holds.** A seat held by another client shows "held by X since T". Taking it over is always an explicit step.
  - **`/chi` is the seat board.** It is a table of every seat plus the unseated sessions, with a detail column and the rail's own menus. ⌘2 still opens the rail. ⌘2 pressed from the dispatch input opens the board (`chi.board`).
  - **Pop out joins Window 2.** A seat's or a pane's Pop out puts it into the open secondary window as a tab. It opens a new window only when none exists. The seat stays addressable while it is out there. Closing Window 2 brings its panes back to the main window.
  - **Actions.** A `chi` action can target a seat by name. The Editor has a seat field, and the runner's liveness, permission and trust guards still apply.
  - **Settings → Profile, App lock and Devices (D-05, local).**
    - The app locks on idle or with Lock now (⌘⇧L), and unlocks with a PIN or passphrase.
    - The lock screen says what is still running underneath.
    - Devices shows the daemon's current exposure, read-only, and says plainly that it is not a security boundary.
  - **Light mode.** The cost HUD, tool feed and permission inbox use theme colours instead of fixed dark greys.
  - **`iyke`.** The bridge is at API level 5, with seat routes. The `iyke seat ls | create | resume | fill | clear | release` commands and `iyke terminal-send --seat` ship in iyke-cli v0.6.0.

## 0.15.1

### Patch Changes

- 3db56cc: Pin `@tauri-apps/api` to `~2.11.0` to match the `tauri` crate (2.11.x, locked in `Cargo.lock`). `@tauri-apps/api` 2.12.0 was published to npm on 2026-09-26. The release workflow installs without a frozen lockfile, so `^2.1.1` picked 2.12.0, Tauri's version check refused the mismatch, and the v0.15.0 build failed on every platform. v0.15.1 ships Phase 6.

## 0.15.0

### Minor Changes

- 42205c9: **Phase 6: actions, menus and keys.** Every menu item, key and shortcut in the shell is now data that you can see, rebind, reorder and extend. It lives in two files at two scopes: `~/.ikenga/{actions,keybindings}.json` for personal, and `<project>/.ikenga/…` for project.
  - **One key dispatcher.** The registry is the single place keys fire from. It covers the workspace, the rail, the palette, zoom, the terminal chord table and the leftover widget handlers.
    - Chords wait up to 900 ms, and only when a chord starting with ⌘K is actually bound; otherwise ⌘K opens the palette immediately.
    - Typing and IME never fire a shortcut.
    - The macOS menu-bar accelerators are deduplicated, so a key fires once.
    - **Windows/Linux:** Alt+1–6 now focuses pane N. Ctrl+1–3 still switches the rail.
  - **OS-wide shortcuts.** Summon, window screenshot and pane screenshot are ordinary keymap rows with `scope: 'os'`. You can rebind them in your personal file. A project or package can never claim an OS-wide key.
  - **Menus render from data.** The Explorer, tab, pane `⋯`, status bar, rail, palette groups and the native menu (76 items across 8 files) all come from the effective model.
    - Reorder or hide an item in `actions.json` and it applies live, with no restart. Locked items can move but never hide.
    - Package actions appear where their manifest places them.
  - **Your own actions.** There are six run kinds: `chi`, `shell`, `iyke`, `skill`, `workflow` and `open`, plus built-in and package kinds.
    - **Trust in a project.** In an untrusted project, `shell`, `iyke`, `skill` and `workflow` actions refuse until you trust them in the trust sheet, and editing the command asks again. An untrusted project's keybindings are "held until trusted".
    - **Test run** previews rather than acts. For `shell`, and for `iyke` actions that send a POST, it shows what would run instead of running it.
  - **Settings → Actions, menus and keys (D-06).** It has five parts: the Actions list, Editor, Menus, Keys (with conflicts), and Import. Import takes a package, the core of your VS Code `keybindings.json`, or a teammate's project file. An import never overrides a binding you already have.
  - **`iyke`.** The bridge is now at API level 4, with actions, menus and keys routes. The matching commands (`iyke actions`, `iyke menus` and `iyke keys`) ship in iyke-cli v0.5.0.
  - **Packages.** A manifest can request a single-stroke `key` on `ui.context_actions[]` (G-PKG-KEY). It is granted only if the key is free. `ui.command_palette[].action` is now typed.
  - CI now builds against `@ikenga/contract` HEAD again. The pin added during Phase 6 has been removed.

## 0.14.1

### Patch Changes

- df6d123: **Duplicate and blank surfaces from the 0.14 re-architecture.**
  - **Settings** lists its nine sections once. The nav sits inside the pane (D-03), and the sidebar stays the Explorer.
  - **Chi and Ngwa sidebars are no longer blank.** Chi shows Sessions and Ngwa shows the project's equipment (D-01). Clicking Ngwa now lands on `/ngwa/installed` instead of `/claude`.
  - **One project switcher.** The rail-foot copy is gone; the title-row chip does the job.
  - **One greeting on the Project dashboard.** The Obi canvas hides its own greeting while the daily address shows.
  - **One toast per permission ask.** The terminal permission inbox no longer fires its own OS notification for asks the notification centre already records.
  - **The Ngwa Store uses the shared D-07 states.** Loading shows the ember pulse, and the offline state has a Retry. Two unmounted legacy components (`PkgsSurface`, the old Ngwa facet bar) were deleted.

## 0.14.0

### Minor Changes

- a9cd840: **Phase 5b: flows, viewer and pane chrome.**
  - **Onboarding (D-04).** Consecration is rebuilt as seven steps: welcome, engine, project, equipment, look, shortcuts, done. It has a step rail, resume/offline/engine-none states, and a Personal/Project scope switch. It never scaffolds into `~/.claude/` implicitly.
  - **Daily address.** It sits on the Project dashboard. It shows project-scoped runs and unresolved permissions, is dismissible once a day, and has a real Workspace setting.
  - **Notifications.** A notifications table (`shell_notifications`, migration 0066) records permission, run, update and violation rows. Rows keep a resolved state that is separate from read. Terminal prompts resolve on `Stop`, `PostToolUseFailure` and the next `UserPromptSubmit`. Per-kind mutes live in `settings.json`. The status-bar bell and a notification centre show the rows, toasts are text-only copies of them, and the iyke bridge serves `GET /iyke/notifications`.
  - **Updater (D-07).** One updater flow covers the app and packages: release notes, status-bar progress, restart with a live-session warning, and a package batch that holds any update requesting a new permission for review _before_ installing it.
  - **Automations and restore (D-07).** There is a `/automations` view. A restore wizard covers the whole restore, from picking the file to done, and lists secret names only. Shared Empty, Loading, Error and Offline states each offer exactly one next action.
  - **Viewer and panes (D-08).** The artifact viewer gets new chrome, variants, and CSV and JSON renderers. Package panes get states for loading, consent, crashed, sidecar-down and blocked, with a working "Allow host…". Native menu parity: the macOS tree, plus a `≡` cascade on Windows/Linux, with keys taken from the keymap registry.
  - **New commands:** `notifications_*`, `pkg_trust_preview_incoming` and `secrets_index_names`. Each has its ACL entry.

## 0.13.0

### Minor Changes

- f86a32f: **Phase 5a: settings shell + secrets unlock.** Settings is rebuilt on the
  `urn:ikenga:settings:v1` contract (`~/.ikenga/settings.json` personal +
  `<root>/.ikenga/settings.json` project, KV migration with durable markers),
  collapsing 15 legacy routes into the D-03 nine-section shell with
  Personal/Project scope switching, cross-section search, project-override
  markers with revert, Open file / Copy as iyke, and reset-section. Legacy
  routes (`/settings/activity-bar`, `agent`, `artifact-grid`, `backup`,
  `onboarding`, `packages`, `pkg-audit`, `pkg-health`, `data-health`,
  `terminal`) redirect. Secrets gain a passphrase-gated encrypted layer
  (Argon2id + AES-256-GCM) with set/rotate/unlock/lock commands, idle
  re-lock, a global unlock sheet, Linux Secret Service as the authoritative
  backend with keyutils as a read-only fallback, hardened Stronghold
  migration rollback, and redacted-only reveal in the UI. New commands:
  `secrets_set_passphrase`, `secrets_unlock`, `secrets_lock`,
  `secrets_lock_state`; `secrets_vault_status` now reports
  `locked/configured/idle_timeout_secs/last_activity_unix_ms`; the iyke
  bridge gains `GET /iyke/secrets/lock-state`.
- 8504409: **BREAKING: `ui.nav` removed (DEC-37 cutover).** The `ui.nav` → `ui.views`
  alias had a one-release lifetime (G-MANIFEST-V5 §4) and v0.12.0 was the
  soft-warn release, so the Rust manifest parser now rejects `ui.nav` outright
  with a canonical message naming `ui.views[]`. `Manifest::apply_nav_views_alias`,
  `NavAliasOutcome` and `normalize_nav_route` are gone; `Package::load` does no
  post-parse fixup. The `NavEntry` wire shape survives on the activity-bar
  registry snapshot (pkg-mode sidebar + WP-22 pin seed read it), sourced from
  `ui.views[]`.

## 0.12.0

### Minor Changes

- 476f7df: Phase 4 — manifest v5 contributions and workflows (soft-warn release). The kernel accepts `ui.views[]`, `ui.explorer_sections[]`, `ui.companion_panels[]`, `ui.context_actions[]`, `ui.widgets[]` and top-level `workflows[]` (`@ikenga/contract@0.20.0`); `ui.nav` still parses with one warning per package and is removed in the next release (DEC-37). Adds `pin_on_install`, the `GET /iyke/ngwa/snapshot` and `GET /iyke/explorer/sections` bridge routes (`BRIDGE_API` 3), workflow importers (groundwork, Claude Code workflows, hooks, cron) with a non-executing parser, the Ngwa flow tab and Explorer Automations listing.

## 0.11.0

### Minor Changes

- ae96cff: Phase 1 of the shell UX rearchitecture: the workspace is now organised around three nouns — Project, Chi and Ngwa.
  - **Rail** is exactly Project · Chi · Ngwa · pins · Settings. The old per-pkg activity modes are gone; a v15 persisted store migrates to v16 (unknown modes snap to `project`, file roots fold into the active project, and the pre-migration blob is kept under a `__v15_backup` key). Rail pins are seeded once from the kernel activity-bar registry at upgrade.
  - **Project** gets an Explorer sidebar scoped to the active project, with a section registry and eight built-in sections (files, artifacts, sessions, ngwa-project, automations, todos, scratchpads, views), single-action empty states and a project switcher. Location collapses onto the active project rather than being tracked separately.
  - **Chi** gets a Companion panel: dispatch bar with target picker, session tabs, permission cards, cost HUD, tool feed and a collapsed resting strip. Dispatching with no terminal focused starts a headless `chi_run`.
  - **Ngwa** gets a single `/ngwa/*` route family with an in-route facet bar (kind, system, scope) instead of rail entries. Legacy routes redirect.
  - **Frame chrome**: a title row with exactly two controls, one banner slot, a status bar, a merged single-tab pane row with a tools reveal, and a Shortcuts view generated from a new read-only keymap registry.
  - **Bridge**: `iyke state` reports `active_project` and `bridge_api`, and `GET /iyke/keys` exposes the keymap.

  Verified against the locked D-01 design: 32 resting interactive controls at the default layout against a budget of 132, WCAG 2.5.7 / 2.5.8 / 1.4.11 / 1.4.13 checks green in the browser-mode e2e harness.

### Patch Changes

- 29859dc: The Chi Companion's target picker is now a well-formed menu. Its options were each wrapped in a bare `<div>`, so `role="menu"` owned no `menuitem*` or `group` children (an `aria-required-children` violation that lets an accessibility tree flatten the options into text); same-group options now sit inside one `role="group"` that carries the caption as its accessible name. The chip also follows the APG menu-button pattern: ArrowDown opens it on the first option, ArrowUp on the last, and Home / End move to either end of the open menu.
- ae96cff: Fix two Windows-only papercuts. Console-subsystem children (node, npm.cmd, wsl.exe, taskkill, tmux, …) spawned from the GUI process no longer flash a visible console window — every production spawn site now goes through a shared `NoConsoleWindow::no_console_window()` helper in `platform.rs` instead of each callsite re-deriving `CREATE_NO_WINDOW`, including `terminal::multiplexer`'s tmux probes. (`pty::daemon_client`'s detached `ikenga-server.exe` launch — the most visible offender, a console that stayed open for the daemon's whole lifetime — is covered separately in #201.) Separately, three timeouts tuned on macOS/Linux were too tight for a Windows cold start (Defender scanning a freshly-spawned binary on first exec can add 500ms-1.7s+): the MCP per-call handshake budget is now split from the `tools/call` budget (15s to spawn+initialize, 5s for the call itself), the long-lived sidecar `INIT_TIMEOUT` moved from 5s to 15s, and the agent `--version` probe timeout moved from 2s to 5s.
- ae96cff: Windows home-directory resolution. Over a dozen production call sites read raw `$HOME` — unset on a normal Windows GUI launch — instead of the existing `platform::home_dir()` helper (which falls back to `%USERPROFILE%`/`%HOMEDRIVE%%HOMEPATH%`), so Claude session discovery, agent-ops, backups, the claude-store hook/MCP/skill installer, PATH augmentation, and engine default-cwd resolution all silently failed or fell back to `/` on Windows. `screenshot_cli_control_path()` also had an early `HOME`-read `?` that returned `None` before ever reaching the Windows branch, which doesn't need `HOME` at all — restructured so the Windows branch resolves independently. (The equivalent early-return bug in `log_dir()` is fixed in #201, and the durable env-vault path in `commands/secrets.rs` now uses `%LOCALAPPDATA%\ikenga-actions` per #202 — both out of scope here to avoid three PRs fighting over the same lines.) `npx skills add`'s sandboxed install now also pins `USERPROFILE` alongside `HOME`, since Node's `os.homedir()` reads `USERPROFILE` on Windows and the previous sandbox was a no-op there. Test helpers that fake `HOME` now set/restore `USERPROFILE` too, so they stay hermetic under the new resolver.
- ae96cff: Stop writing vault env files to a world-readable folder on Windows. The runtime `env-vault` and the durable `env` copy used to fall back to `/tmp`, which resolves to `C:\tmp\ikenga-actions` where any local user can read them; they now live in `%LOCALAPPDATA%\ikenga-actions`, inside the user's own profile. Copies left in `C:\tmp\ikenga-actions` by older builds are deleted once per run, before the vault is opened, so the cleanup happens even if the vault fails to open. The cleanup only removes regular files and skips symlinks and junctions, so another local user cannot redirect it into your profile. macOS and Linux paths are unchanged.
- ae96cff: `cargo test` works on Windows again. Test binaries were linked without the Common Controls v6 manifest that tauri-build only gives the app binary, so they loaded System32's comctl32 5.82 (no `TaskDialogIndirect`) and died with 0xc0000139 before running a single test. The manifest is now passed to the linker for every artifact on Windows MSVC targets; other targets are unchanged.
- ae96cff: Windows terminal fixes. Copy/paste goes through the Tauri clipboard plugin instead of `navigator.clipboard` (no more WebView2 clipboard prompt; silent paste failure when it was dismissed), plain Ctrl+C with a selection copies and Ctrl+V pastes, and OSC 52 writes (claude's own copy) reach the system clipboard. Links that wrap across rows are clickable again under ConPTY. The PTY daemon now gets 3s to come up instead of 500ms (every cold start on Windows missed it), spawns without a console window, and a daemon that misses the window is killed rather than orphaned on port 4000. The log file is written to `%LOCALAPPDATA%\Ikenga\logs` again — `log_dir()` bailed on the unset `HOME` before reaching the Windows branch.

## 0.10.3

### Patch Changes

- 6041772: Add the `host.sendToActiveSession` AppBridge verb (#127). Stop holding the kernel `live` lock across registry calls in `reconcile_for_project` so a registry panic can no longer poison it (#131). Write `cwd` for pkg MCP servers in `~/.claude.json` so relative args resolve (#128). Version PRs now open with `WORKSPACE_DEPS_PAT` so their CI isn't approval-gated (#193).

## 0.10.2

### Patch Changes

- 756d5ce: Fix tab drag-to-split, tab reorder, dock drags and pin reordering on Windows. WebView2 blocks HTML5 drag events while Tauri's native file-drop handler is enabled, so these drags now run on pointer events instead; dropping files from the OS onto terminals keeps working on every platform.
- 050d17b: Open each terminal tab's PTY exactly once. Restored and newly opened tabs used to spawn several PTYs (the rehydrate auto-resume and every re-run of the tab's mount effect each started one) and kill all but the last within milliseconds; PTY opens are now single-flight per tab, and a tab closed mid-spawn no longer leaves an orphan process.

## 0.10.1

### Patch Changes

- aa5f2bb: Fix launching Claude terminals on Windows when `claude` lives only in WSL: the `--settings` path is now translated to `/mnt/<drive>/…`, and `wsl.exe -e` stops the distro login shell from expanding the wrapper's `$__status` early.

## 0.10.0

### Minor Changes

- f001bfb: Terminal overhaul (Waves 1-4), OpenRouter engine, and pkg-trust relay.
  - Terminal: desktop PtyManager daemon proxy and session continuity (WP-01, WP-02); deep linking and navigation (WP-05, WP-07); OSC 133 semantic prompts (WP-08); live foreground CWD, rich search options and renderer hygiene (WP-182, WP-183, WP-185).
  - Engines: OpenRouter HTTP engine — the shell half of WP-20.
  - Iyke: pkg-trust relay endpoint for studio project access (WP-04).
  - Manifest parser: accept a boolean `sqlite` capability and a `//` comment field (#179); accept an optional `description`.
  - ACL: grant `pty_daemon_info` and `pty_daemon_shutdown` in allow-app-commands.
  - Scripts and tests: unbreak two dead royalti-video-engine references; cover migration 0063's meetings schema and reader-pool visibility.

## 0.9.0

### Minor Changes

- ce7efaf: feat(webview): pane-chrome session controls + a real origin boundary (PR #163)
  feat(manifest): mirror v4 schema in the Rust parser — session, events, auth_bridge, route partition, allowed_origins (PR #162)
  fix(shell): safe import.meta.env, createRoot imports & official Git branch icon (PR #161)
  fix(terminal): resolve performance.now test leakage flake

## 0.8.3

### Patch Changes

- b315b6d: Make `claude --ide` actually work, and stop the IDE lock leaking the bridge token.

  #155 wired `write_ide_lock_file` into `iyke::start`, but the lock was malformed,
  world-readable, and pointed at a server that did not exist. Verified end to end
  against a real `claude --ide` session this time, not by unit test.
  - **The lock is now the shape Claude Code reads** — `pid`, `workspaceFolders`,
    `ideName`, `transport: "ws"`, `runningInWindows`, `authToken`, with the port
    as the file name. It previously wrote `{port, authToken, pid, lock_path}`,
    which the CLI cannot use.
  - **Written 0600.** It carries the iyke bridge bearer token and went out at 0644
    via a plain `fs::write`. `control.json` and the per-terminal hook settings
    both use an explicit private write for exactly this reason.
  - **A real MCP-over-WebSocket server** (`iyke::ide_ws`) now answers on the port
    the lock advertises, authenticating on `x-claude-code-ide-authorization`.
    Implements `initialize`, `tools/list` and `tools/call` for the tools the shell
    can honestly answer — `getWorkspaceFolders`, `openFile`, the selection pair
    and `getDiagnostics` — and returns an explicit error for the rest rather than
    a plausible-looking empty success.
  - **The `mcp` subprotocol is selected.** Claude Code sends
    `Sec-WebSocket-Protocol: mcp` and hangs up ~30ms after the handshake without
    sending a frame if the server does not select it, so nothing above the
    handshake can detect the failure.
  - **Stale locks are reaped at start.** `Drop` does not run on SIGKILL, and a
    stale lock points `claude` at a dead port. Reaping is narrow: only locks whose
    `ideName` is ours and whose pid is gone. `kill(pid, 0) == 0` alone was not
    enough — a live process we do not own fails with `EPERM`, which would have
    read as dead.
- 5d3f558: Make the terminal's live view of a Claude session actually receive events —
  cost HUD, tool-call feed, permission inbox, git ledger (#149).

  All four are mounted in `shell/panes/views/terminal-view.tsx` and none had ever
  received a single event, for three independent reasons:
  1. **Nothing was posting.** The hooks and `statusLine` were installed by the
     `CLAUDE_CONFIG_DIR` overlay, which hardcoded `port: 0` — so every hook fired
     `curl … http://127.0.0.1:0/iyke/hooks/event`. The overlay is gone; the wiring
     now rides `claude --settings <file>`, documented by the CLI as loading
     _additional_ settings, layered over user/project/local rather than replacing
     them. The user's real `~/.claude` is discovered natively and never written.
  2. **Nothing could read.** `tool-call-feed.tsx`, `cost-hud.tsx` and
     `permission-inbox.tsx` each hardcoded `http://127.0.0.1:4000`, a port the
     bridge has never bound — it takes a dynamic one. They now go through
     `iykeFetch`, which resolves the live endpoint and bearer token.
  3. **One route did not exist.** `permission-inbox.tsx` POSTed to
     `/iyke/hooks/decision`, which was never registered, so the operator's
     approve/deny 404'd. Added as record-and-broadcast.

  The settings document is written by `iyke::hook_settings` at bridge start —
  the one moment the real port and token both exist — beside `control.json`, 0600
  because it carries a bearer token, and removed alongside it on clean shutdown
  (a `SIGTERM` skips unwinding and leaves both behind — verified, and identical to
  `control.json`'s existing behaviour; a stale file only ever points at a dead port,
  and the wrapper reads the path from the live endpoint, never from disk). A stale port
  is therefore impossible by construction rather than merely unlikely, and every
  curl in the document is authenticated. Only terminals Ikenga launches are wired;
  a `claude` started by hand in a plain shell is untouched.

  Two limits stated plainly. `/iyke/hooks/decision` is **record-only**: the
  `PreToolUse` hook has already returned `{"continue": true}` by the time a human
  sees the request, so it cannot retroactively gate the call — a real gate means
  holding that response open, which is a separate design. And the IDE lock file
  (`~/.claude/ide/<port>.lock`) is still unwired; `write_ide_lock_file` only ever
  got `port: 0` and the literal token `"ikenga-token"`, so IDE discovery has never
  worked either. Both tracked in #149.
- b4b45b6: Close the follow-ups left open by the terminal-continuity work: a permission
  gate that can actually gate, working `claude --ide` discovery, visible parked
  packages, and an opt-in terminal resume.
  - **A real `PreToolUse` gate (#154).** `/iyke/hooks/event` now holds the hook
    response open while a human decides in the permission inbox, opt-in per
    terminal via `permissions.hold_terminal_<id>` (default off). The three
    timeouts nest explicitly — server hold 30s < `curl --max-time` 35s < Claude
    Code hook timeout 40s — because a hold that outlives the hook's own curl is
    a gate that silently passes every tool call through. Deny is expressed as
    `hookSpecificOutput.permissionDecision`, not `continue: false`, so denying
    one tool call does not end the conversation.
  - **`claude --ide` discovery (#155).** `write_ide_lock_file` is wired into
    `iyke::start` with the live bridge port and token and removed on shutdown, so
    a stale lock cannot point `claude` at a dead port. It was previously correct
    but unreachable, and its only historical caller passed `port: 0` and a
    placeholder token.
  - **Parked packages are visible and recoverable (#157).** The activity-bar rail
    badges a parked pkg instead of showing an entry indistinguishable from a
    healthy one, and the pkg sidebar surfaces the park reason with a retry.
    `ActivityBarEntry` now carries the pkg name, so a multi-view pkg is
    identifiable by its own name rather than by its first `ui.nav` view.
  - **Opt-in terminal resume (#133).** A default-off `terminal.resume_on_start`
    setting; when enabled, rehydration respawns previously running tabs including
    those in unfocused panes, preserving the Claude session id, rather than
    waiting for someone to look at the pane.
- 5d3f558: Make Ikenga-launched Claude terminals continuous across refreshes and restarts,
  and fix hook attribution so each terminal tab sees only its own events.
  - **Per-terminal hook settings.** The `claude --settings` file is now written at
    PTY-spawn time (`claude-hooks-<terminalId>.json`) rather than once at bridge
    start, and every hook/statusline URL carries `?terminal=<id>`. Rust adds
    `ikenga_terminal_id` to each event, so the tool-call feed, permission inbox,
    git ledger, and cost HUD can distinguish terminal A from terminal B even when
    both share the same cwd.
  - **Refresh reattach.** `rehydrateFromDb` now calls `ptyTerminalList()` before
    respawning and restores the `ptyId` of any matching live PTY. `SingleTerminal`
    attaches via the existing atomic `Pty.attach` handshake instead of spawning a
    duplicate.
  - **Restart resume.** `SessionStart` hook `session_id` is captured and persisted
    on the terminal tab. When the tab is later respawned (app restart or manual
    restart), `claude` is launched with `--resume <session_id>` so the previous
    conversation returns.
  - **Statusline per terminal.** The `statusline://snapshot` event and
    `GET /iyke/statusline/snapshot` endpoint now carry a per-terminal map;
    `CostHud` filters to the terminal it belongs to.
  - **Daemon-backed terminals (#102): deferred.** This PR fixes continuity without
    moving PTYs into the server. Daemon-backed PTYs remain the right long-term
    architecture for multi-window / remote sessions and will be scoped as a
    separate work package against #102.
  - **Package npm dependency materialization (#150).** Registry, local, dev, and
    iyke installs now run `npm install --omit=dev` for packages that declare a
    `lifecycle: "long-lived"` MCP server, preventing `ERR_MODULE_NOT_FOUND` on
    first boot. Falls back to `bun install --production` if npm fails.

## 0.8.2

### Patch Changes

- ceb9398: Stop pointing terminals at a throwaway `CLAUDE_CONFIG_DIR` overlay, so `claude`
  in an Ikenga terminal uses your real `~/.claude` (#149).

  Every PTY the shell spawned got `CLAUDE_CONFIG_DIR` set to
  `$XDG_RUNTIME_DIR/ikenga/claude-overlay`, with the user's real assets symlinked
  in. Two of those symlinks silently never happened: the builder looked for
  `~/.claude/credentials.json` and `~/.claude/.claude.json`, while the real files
  are `~/.claude/.credentials.json` and `~/.claude.json` (in `$HOME`, not inside
  `.claude/`). Both `if target.exists()` checks failed and skipped, so `claude`
  started against a config dir with no credentials and no `projects` map — asked
  you to log in and to trust the folder, then wrote a SECOND config there. On a
  real machine that meant a 2 KB / 0-project config shadowing a 116 KB /
  23-project one, and because `$XDG_RUNTIME_DIR` is wiped on reboot, a fresh login
  after every restart.

  The overlay's one legitimate purpose was seeding `settings.json` so the shell
  could inject its statusline and hooks invisibly. That never worked either:
  `ensure_claude_overlay_dir` hardcoded `port: 0` and no token, so it wrote
  `curl … http://127.0.0.1:0/iyke/statusline/event` and the same for hooks, on
  `PreToolUse` / `PostToolUse` / `SessionStart` / `SessionEnd` /
  `UserPromptSubmit`. A failing curl on every tool call is worse than no
  injection, so nothing of value is lost by removing it.

  Terminals now use the user's real config natively — which is what the
  2026-07-20 overlay retirement already did for the chat path and missed here.
  `src/pty/overlay.rs` and the two `configure_overlay_*` writers are deleted;
  `write_ide_lock_file` is kept but marked uncalled, because its only caller was
  the overlay passing `port: 0` and a literal `"ikenga-token"`, meaning IDE
  lock-file discovery has never actually worked. Re-wiring it must pass the live
  iyke bridge port and bearer token.

  A caller that sets `CLAUDE_CONFIG_DIR` explicitly (via `opts.env` or the app's
  own environment) is still honoured.

## 0.8.1

### Patch Changes

- 944031f: Fix the dead iyke FE⇄backend channel: grant the app's own commands in the Tauri
  ACL (#140), and stop the smoke gate confusing "bridge broken" with "app is on
  onboarding" (#147).

  **#140.** In v0.8.0 no terminal could spawn, the shell never published its
  state, and `iyke` could not drive the app. Cause: `7ccf4e87`, a Dependabot
  advisory sweep, moved us from tauri 2.11.0 to 2.11.5. The ACL gate in
  `tauri/src/webview/mod.rs` changed in 2.11.2 from

      if (plugin_command.is_some() || has_app_acl_manifest)

  to

      if (plugin_command.is_some() || has_app_acl_manifest || !is_local)

  — hardening so that "remote content can never reach custom commands unless an
  explicit `remote` capability has been configured for them". The shell's main
  window loads remote content by design: it is built with
  `WebviewUrl::External("http://localhost:<viewer_port>/")` so the shell is
  same-origin with the viewer-server that serves `/__viewer/*`. From 2.11.2 on,
  that made `is_local` false and put all 238 of the app's `#[tauri::command]`s
  behind an ACL that granted none of them. Every invoke was rejected with
  `Command <name> not allowed by ACL` — `pty_spawn`, `iyke_set_shell`,
  `iyke_dom_done`, `settings_get`, `detect_system`, the lot. Dev builds were
  unaffected because there the window URL equals `build.devUrl`, so the origin is
  Local; the regression was therefore invisible in `tauri dev` and to every
  compile-time gate. v0.7.2 predates the bump, which is why it works; v0.7.3 was
  the first build to carry it and was never shipped.

  Fixed by adding `src-tauri/permissions/app-commands.toml`, which declares the
  app ACL manifest and grants `allow-app-commands` to the `main` and `detached-*`
  windows. `pkg-*` child webviews — the pkg-browser's arbitrary partner portals,
  whose capability has a deliberately wide-open `remote.urls` — get only
  `allow-iyke-browser-reply`, so the tauri hardening is kept rather than worked
  around: partner-site JS now genuinely cannot reach `pty_*`, `secrets_*` or
  `db_exec`, which before 2.11.2 it could.

  Because the file exists, app commands are now ACL-gated on local origins too, so
  an omission fails identically in `tauri dev` and in a release build. On top of
  that, `bun run test:acl-parity` asserts that the grant list and
  `tauri::generate_handler!` are the same set, and runs first in CI — it takes
  milliseconds and is the check that would have caught this.

  **#147.** The launch smoke gate could not tell a dead bridge from a healthy app
  parked on the onboarding wizard: both produce `/iyke/dom` timeouts and a null
  `shell.mode`/`route`, because onboarding renders edge-to-edge without the
  `Workspace` that mounts `useIykeBridge`. That confound invalidated an entire
  session's reproduction of #140. Onboarding now mounts the bridge itself and
  publishes a literal `route: '/onboarding'` — deliberately not via
  `useIykeShellSync`, which derives the route from the focused pane and on a first
  run would confidently report `/`. The gate checks `/iyke/state` before probing
  `/iyke/dom`, and on an onboarding route exits 2 with `INCONCLUSIVE` and an
  explicit "the bridge is alive, the seed did not take" rather than blaming #140.
- 4ee85fe: Add a launch smoke gate to the release pipeline, and stop the iyke bridge
  swallowing its own failures.

  **The gate.** Every check in the pipeline verified that the code compiles and
  its units pass; none of them ever started the app. That is how v0.8.0 shipped
  with a dead iyke FE⇄backend channel and no terminal able to spawn, while
  typecheck, both cargo checks, 786 Rust tests, 804 frontend tests, CI and all
  four release legs were green (#140). `scripts/launch-smoke-gate.ts` now launches
  the built binary on the Linux release leg under `xvfb-run` and probes
  `GET /iyke/dom`, which round-trips backend → FE listener → `invoke` → backend
  and so fails on exactly that class of break. Verified against both artifacts:
  passes on v0.7.2, fails on v0.8.0 with `iyke://dom-request timed out after
  5000ms`. A smoke failure fails the build job, so the release stays a draft and
  never becomes `Latest`.

  Two things the gate has to work around, both of which would otherwise make it
  lie. A virgin data dir is a first run, and a first run renders `/onboarding`
  without the Workspace chrome that mounts the bridge — so it boots once to let
  the app migrate its database, seeds onboarding as complete, then relaunches and
  probes that second boot. And `control.json` outlives the process it describes,
  so it is deleted before the relaunch; otherwise the probe dials a dead port and
  reports a connection error indistinguishable from a hung frontend.

  **Diagnosability.** Every `.catch(() => {})` around an iyke resolve now names
  the failing command, so "the listener never registered" and "the listener ran
  and could not answer" stop producing an identical backend timeout. The console
  instrumentation is installed at frame 0 in `main.tsx` rather than by
  `useIykeBridge`, which removes the circularity that left `/iyke/logs` empty and
  healthy-looking precisely when the bridge was broken.

  **Capability snapshots.** `pkg_capability_snapshots` rows are now torn down with
  the install record, so a dev mount's implicit approval can no longer outlive the
  mount and silently pre-approve a later real install of the same pkg id (#144).

## 0.8.0

### Minor Changes

- d3f02ae: Remote-access wave 2: the headless server surface, plus two terminal fixes and
  a credential-leak fix.

  **Security — the daemon no longer leaks its own credentials into every PTY.**
  `pty::spawn_inner` inherited the parent environment wholesale, and
  `bin/ikenga-server.rs` has clap read `IKENGA_AUTH_TOKEN` from the environment,
  which systemd populates from `/opt/ikenga/.env`. Anyone who could open one
  terminal could read the bearer token that grants terminals — a credential that
  outlives the session and survives revoking the client. Privilege _persistence_
  rather than escalation (holding the token already implies shell access), which
  is why this ships as a fix.

  Two layers: `ikenga-server` scrubs `IKENGA_AUTH_TOKEN` / `IKENGA_VAULT_KEY`
  from its own environment once clap has read them, and `pty::is_host_only_env`
  denylists those plus `IKENGA_SECRET_*`. The `env_clear()` before the inherit
  loop is load-bearing and not obvious: `CommandBuilder` seeds itself from
  `std::env::vars_os()` at construction, so it inherits by default and skipping a
  key in the loop leaves the already-inherited copy in place. Agent credentials
  (`ANTHROPIC_API_KEY` and friends) are deliberately still inherited — a remote
  terminal holding the box's agent auth is the point of the design. The split is:
  unprefixed env reaches agent CLIs, `IKENGA_*` host credentials never reach a
  shell.

  **Terminal labels can no longer collide.** `/iyke/terminal/spawn` rejected a
  duplicate label by scanning for `status == "running"`, which cannot see a
  terminal that has been spawned but has not yet reached `running` — so two
  concurrent spawns with the same label both passed, roughly 1 in 5. Replaced
  with `PtyManager::reserve_label`, which takes the name under a lock and holds
  it until `set_label` succeeds; `LabelReservation`'s `Drop` releases it on every
  early return so a failed spawn doesn't strand the name.

  **Popped-out terminals no longer fight over the PTY size.** Two windows
  attached to one PTY at different sizes drove conflicting resizes and corrupted
  the reflow. Attached non-owning viewers now skip `ptyResize` while their window
  is unfocused (active viewer wins), and an unchanged size is a no-op on the Rust
  side.

  Also lands the headless server surface behind it: static pkg serving with
  lexical-then-canonical traversal checks, the fs-socket transport, and the
  symlink-escape fix in the watcher allowlist.

### Patch Changes

- fe3554e: Bump the pinned Bun runtime from 1.3.14 to 1.4.0, and add native
  `windows-aarch64` (Windows on ARM) as a supported Bun target.

  `BUN_VERSION` and the per-target sha256 table in `src-tauri/src/runtime.rs` are
  the source of truth for both the runtime fetch path and the system-Bun
  acceptance floor (`IKENGA_BUN_PATH` → system Bun ≥ pin → SHA-pinned fetch).
  `scripts/fetch-bun.sh` mirrors both, and the `pin_table_matches_fetch_bun_script`
  test asserts the two stay in lockstep — so this updates them together.

  All five per-target sha256s come from the published `SHASUMS256.txt` for
  `bun-v1.4.0`; the linux-x64 zip was additionally downloaded and hashed locally
  to confirm the manifest, and `fetch-bun.sh --target linux-x64` was run
  end-to-end (download → sha verify → unzip → `bun --version` reports 1.4.0).

  `windows-aarch64` is new: `BUN_TARGET` previously fell through to `unsupported`
  on Windows/ARM, so those hosts never got a fetched Bun and fell back to PATH.
  Its sha256 is covered by the lockstep test — verified by deliberately corrupting
  it and confirming the test fails naming that target.

  Note the raised floor: a system Bun older than 1.4.0 is now rejected and falls
  through to the fetched copy.
- 92d615a: Move the headless `ikenga-server` daemon into its own crate so it is no longer
  bundled into the desktop app — fixing macOS universal releases, which had been
  failing outright.

  Tauri's bundler enumerates every `[[bin]]` target of the Tauri crate and copies
  each one into the app bundle, with no config to opt a binary out. While the
  daemon was a second `[[bin]]` of `ikenga-desktop` it was silently shipped inside
  every `.app`, `.deb`, `.AppImage` and `.exe`, and on `universal-apple-darwin` it
  broke the build: Tauri `lipo`s only the _main_ binary into the universal target
  directory, so the bundler then looked for a
  `target/universal-apple-darwin/release/ikenga-server` that was never created.

  That is what left v0.7.3 a draft with 7 of 10 assets. The `[[bin]]` arrived in
  `5c8d19a7` (#98) and is not in v0.7.2, which is why the pipeline was green until
  then — and why every subsequent release would have failed the same way.

  `src-tauri/server/` is now its own crate and a workspace member, depending on
  `ikenga-desktop` with `default-features = false`. The bundler never sees it, and
  the daemon ships the way it is actually deployed: built by
  `scripts/server/deploy.sh` and run under systemd on its own host. Desktop
  bundles lose a binary they never needed.

  `scripts/sync-version.mjs` now propagates the version into the new crate and its
  `Cargo.lock` entry, so `ikenga-server --version` stays in lockstep; it fails
  loudly if either pattern stops matching.

## 0.7.2

### Patch Changes

- 25c5085: Point the registry and primitives catalog at `registry.ikenga.dev` instead of the
  GitHub-hosted `royalti-io.github.io` URL. Same content, same signing key — a
  hostname we own, so the registry no longer depends on which GitHub org holds the
  repo. Kept in lockstep with `@ikenga/cli`.

## 0.7.1

### Patch Changes

- 1485bb4: Fix the approve gate silently discarding Reject / Approve / Retry clicks.

  Two independent bugs combined into a single silent failure: `pausedDraftFromRow`
  never copied `row.id` onto the view model, so every action invoked with
  `draftId: undefined`, and `pa_actions_reject`'s WHERE clause refused the
  `failed` rows the panel actually offers Reject on. The panel optimistically
  marked the row resolved and removed it either way, so the gate looked like it
  had worked while the database was untouched.

  Cherry-picked to main from `spike/sandbox-containment`, where it was blocked
  behind unrelated artifact-sandbox work.

## 0.7.0

### Minor Changes

- 965fd14: The in-app chat surface is gone, replaced by Chi — a runtime for driving coding
  agents through the shell instead of a chat pane bolted onto it. **This is
  user-visible and breaking**: anyone relying on the old in-shell chat pane will
  find it removed, not migrated. The chat panel, its backend session store, and
  `chat_sessions`/`chat_user_turns` are deleted outright (migration 0060), along
  with the standalone AI-elements component library and the unused Gemini ACP
  engine path it depended on. If you had conversations parked in the old chat
  pane, they do not carry forward.

  In its place:
  - **Chi agent runtime.** New `chi_run` / `chi_resume` / `chi_cache` plumbing
    (migration 0059) drives real coding-agent sessions from the shell, with a
    local cache so history survives restarts. The Claude Code engine merges its
    native `~/.claude/projects` sessions into `chi_list`, so sessions started
    outside Ikenga show up alongside ones started inside it.
  - **Multi-engine support.** Beyond Claude Code, `chi_run` now has real parity
    for a Codex engine, a stub for `cursor-agent`, and a new Antigravity engine —
    the legacy Gemini ACP path is retired in the same pass.
  - **Terminal multiplexer + tmux persistence.** Chi runs live in a real
    multiplexed terminal backed by tmux sessions, so a run's terminal state
    survives disconnects instead of dying with the pane.
  - **iyke HTTP bridge for Chi.** `/iyke/chi/{run,resume,status,list,cancel}`
    lets an external controller drive Chi the same way it already drives
    terminals and panes.
  - **Headers-only mailbox index** (migration 0058, `email_index`) for faster
    mail lookups without pulling full message bodies.
  - **Telemetry consent surface removed** along with the chat UI it was attached
    to.

  Fixed:
  - The sidebar's active section now re-syncs to whatever pkg route the focused
    pane is actually on, on both navigation and cold start — deep links and
    restored sessions no longer snap back to the generic "app" mode and lose
    their pkg-specific side menu.
  - The artifact viewer now sends `Cache-Control: no-cache`, so editing an
    artifact file no longer leaves the viewer showing a stale cached copy.

## 0.6.2

### Patch Changes

- b6328c4: Agents driving Ikenga over the iyke bridge can now create the terminals they
  work in, read what their timers fired, and link that runtime work to the durable
  task board — the three gaps that made the multi-agent story unreachable from
  outside the app.
  - **Terminal lifecycle** — `POST /iyke/terminal/{spawn,kill}`. Spawn round-trips
    through the frontend so an agent's terminal is an ordinary visible tab you can
    watch, pop out, or take over, rather than an invisible Rust-local PTY. The
    follow-up lease addresses a concrete `pty_id`, since one terminal can own
    several PTY records and taking the first match could lease a dead one.
  - **Agent inbox** — `GET /iyke/agent/inbox` + `POST /iyke/agent/inbox/ack`.
    Timers had been writing to `iyke_agent_inbox` all along with no way to read it,
    which made `/iyke/timer/schedule` a no-op for agents. Scheduling against an
    unregistered agent now returns an actionable 400 instead of a raw foreign-key
    error.
  - **Task board link** — migration 0057 adds a nullable `iyke_todos.task_id`
    (deliberately no foreign key, so deleting a task orphans a runtime todo rather
    than failing), plus `/iyke/task/{list,create,update,complete}`.
  - **Email actions** — migration 0056 adds `email_actions` +
    `email_triage_cursor`, with proposal lifecycle columns keeping proposals,
    approvals, and executions in one audit trail.

  Supporting UX: terminal tabs are named for what they run and where
  (`claude · shell`) instead of every tab reading "Terminal"; dropped OS files
  route to the surface under the cursor, inserting a shell-quoted path in a
  terminal or attaching an image in the composer; the updater holds at `installed`
  and never auto-relaunches, so a restart can't discard in-flight work; detached
  windows can set their own OS title so pop-outs are distinguishable in the window
  list.

## 0.6.1

### Patch Changes

- 4cd5ad4: Reopening Ikenga while it's already running now focuses the existing window
  instead of launching a second copy. Previously a double-clicked launcher (or an
  app reopen during an update) forked a whole second instance — its own SQLite
  handle, iyke bridge, and pkg kernel — which then raced the running instance on
  the shared database. Added `tauri-plugin-single-instance`, registered first so
  the second process forwards its launch to the running window and exits.

## 0.6.0

### Minor Changes

- 3c60f59: Terminal ergonomics, app-wide zoom, and a collapsible sidebar.
  - **Shift+Enter inserts a soft newline** in the terminal instead of submitting.
    A bare terminal can't distinguish Shift+Enter and sends a carriage return for
    both, so multi-line input in the `claude` CLI (and other TUIs that accept it)
    didn't work; Shift+Enter now sends a line feed the app reads as a literal
    newline — the same distinction `/terminal-setup` configures in iTerm2 / VS Code.
  - **App-wide zoom** (⌘/⌃ with `=` / `-` / `0`). One level for the whole shell —
    chrome, panes, pkg iframes, and the xterm canvas — applied at the webview
    level so text stays hinted and the terminal re-fits its PTY correctly. A
    discrete ladder means zoom-out then zoom-in always returns to a crisp 1.0.
    The level persists and syncs across detached pop-out windows.
  - **Collapsible sidebar.** ⌘B toggles it, and clicking the already-active
    activity-bar item collapses/reopens it (clicking a different item always
    reopens). The collapsed state persists across restarts.
  - **`/iyke/sidebar` verb** (`toggle` | `open` | `close`) drives the same state
    over the iyke bridge, and the sidebar's collapsed state is now reported in
    `/iyke/state` so it's observable, not just actuate-only.

## 0.5.1

### Patch Changes

- 209710e: Fix in-app updates reading as a mid-process crash on Linux. An app update now
  holds at an explicit "installed — Restart to finish" state with a Restart
  button, instead of relaunching the moment the install completes and tearing the
  window down out from under you (which, with the download bar frozen at the
  elevated `dpkg` step, was indistinguishable from a crash even though the update
  had actually applied). The opt-in "install app updates automatically" setting
  keeps relaunching on its own.

  Note: this smooths the _next_ update — an update installed by an older build
  still relaunches the old way; the Restart-to-finish flow takes effect for
  updates applied from this build onward.

## 0.5.0

### Minor Changes

- ad7a62d: Retire the per-session `CLAUDE_CONFIG_DIR` overlay; chat sessions now use claude's own discovery.

  **Chat / transcripts**
  - Chat sessions reach exact parity with a plain terminal: 143 skills, 33 agents, 298 commands, 23 MCP servers (was 129 / 33 / 271 / 8 under the overlay).
  - Transcripts land in `~/.claude/projects` and are resumable with `claude --resume`, both inside and outside the app. 19 pre-existing transcripts were migrated.
  - Transcript retention pinned rather than left unset, so the 30-day sweep no longer eats history.
  - Abandoned threads are GC'd on close, safely under concurrent mounts.
  - Claude child processes shut down gracefully on SIGTERM.

  **Terminal**
  - Pop-out no longer shows blank scrollback: buffered output is held until a live chunk actually lands, and the PTY attach seam is closed in Rust rather than deduped in JS.
  - PTY reader-thread panic guard plus a live-session cap.
  - Terminal PTY is disposed and the xterm/webgl context evicted on tab close.
  - A SIGWINCH repaint nudge is issued when a terminal is attached into a
    detached pop-out, and again when the pane is reclaimed by the origin window,
    so a full-screen TUI is prompted to redraw at the geometry it is actually
    being displayed at. This does not repair scrollback that was already written
    at the previous geometry — raw-replay rewrap remains structural, and
    line-mode shells are unaffected by the nudge.

  **Pkgs / kernel**
  - Settings-secret env is injected into sidecars from Stronghold at both spawn sites.
  - Pane lifecycle: xterm cache, stable tab keys, pooled pkg iframes, pkg-MCP event relay.
  - Two-line pkg menu header with subtitles on `PkgMenuItem`.
  - Studio: nested-route subresource inlining, `host.openFolder` trust wiring, dev-reload sidecar reap, per-folder trust gate.

  **Fixes**
  - `~/`-rooted paths are now detected by the terminal path linkifier, unblocking `resolvePath`'s previously unreachable tilde-expansion branch.
  - Artifact `file:` data sources resolve against the artifact mount instead of falling through to mock.
  - Dock ⌘J can no longer strand the dock in `hidden`.
  - `main.tsx` can no longer brick on a failed boot module load.
  - Revived the two dead `/iyke/logs` filters.

## 0.4.0

### Minor Changes

- bb6b519: Tab + artifact context menus with pin-to-sidebar, first-party host.openArtifact verb (sender-pane resolution), multi-window follow-ups (focus-changed emission, focused-window screenshots with main fallback, label uniqueness, webview leak cleanup, registry liveness), detached-terminal scrollback replay, and operator identity threaded through hostContext.

## 0.3.0

### Minor Changes

- 804c7a0: Multi-window Phase 1 — thin-window substrate + Flavor C (detach single surfaces).

  A window is now a thin webview rendering a declared `surface_set`, backed by the
  shared Rust core and coordinated by Tauri events (no client-cache mirroring).
  Adds the `G-WINDOW-MODEL` contract (`@ikenga/contract/window`), a Rust window
  registry (`window_spawn`/`close`/`list`), per-window-aware pkg-pane parenting
  (de-`"main"`'d), a thin `boot/detached` FE entry with per-window state isolation,
  and **pop-out** detached windows for **chat**, **viewer**, and **terminal**
  surfaces (the terminal attaches to the shared core PTY without owning it). The
  primary window is unchanged. Per-window cost on Linux: a thin detached window is
  ~half a full window's WebKitWebProcess RSS.

## 0.2.9

### Patch Changes

- e1bd064: 0.2.9 — release the 12 commits accumulated since v0.2.8:
  - **AskUserQuestion inline turn** (ADR-011 Phase 3) in chat
  - **Pkg orphan/broken-install detection** with one-click cleanup
  - **DB migrations 0052/0053/0054** — social_queue `media_url` + `hashtags`; atelier wave-4 research + strategy domains
  - **fix:** bind `viewer_port` (not `_viewer_port`) so the release-window URL compiles
  - **fix:** harden the sidecar supervisor against wedged children
  - **ci:** single universal macOS build to cut Actions cost

  No breaking changes; advances the auto-update channel off the v0.2.7 stopgap.

## 0.2.8

### Patch Changes

- Trusted-pkg capability tier (ADR-017) + mutation-worker stack. Signature/provenance-gated elevated capabilities for builtin + signed-registry pkgs: `host.fetch` (mediated proxy with host-side secret injection + SSRF defense), `capabilities.secrets` (named-secret injection), `host.invoke` (scoped command allowlist). Outbound reply-intelligence pulls Twenty CRM live via `host.fetch`, retiring the local mirror. Mutation worker: durable secrets copy for overnight sends, failure surfacing UI, migration `0051`. Install sheet surfaces declared elevated caps + a trust banner; `/settings/pkg-audit` violations view. Fix: release bundle preserves `builtin-pkgs/` per-pkg directory structure (no longer flattened).

## 0.2.7

### Patch Changes

- Heal stale package routes + fix FE SQLite pointing at an empty database. (1) A saved pane at an unregistered pkg subpath (e.g. `/pkg/com.ikenga.tasks/tasks` after tasks moved to a single root route) now redirects to the pkg's primary route instead of a hard "not registered" error. (2) The frontend SQL layer was opening an empty db in the app config dir while all data lives in the app data dir — layout persistence silently fell back to localStorage and "clear local data" silently cleared nothing; both now hit the real database.

## 0.2.6

### Patch Changes

- Grant the updater + process plugin ACL to the main window. The in-app app updater was dead-on-arrival in every prior build — plugin:updater|check was never allowed in capabilities/default.json, so the update check silently failed and About always said "up to date". First build that can self-update via the banner / About page.

## 0.2.5

### Patch Changes

- eb6d578: Fix the pkg update flow: updates are only offered for registry-source installs (builtins update with the shell; dev/local installs are a working tree), one failing pkg no longer silently aborts the rest of the batch, and failures now surface in danger banners on /packages and the auto-updater. Release manifests now include a `linux-x86_64-deb` entry so deb-installed shells can self-update (they previously downloaded the AppImage and rejected it after the progress bar completed).

## 0.2.4

### Patch Changes

- b1777dc: iyke bridge fixes: `/iyke/click` now reports the actual match result instead of a blind `ok:true`, supports click-by-accessible-name, and `/iyke/go` syncs the activity mode to the navigated route.
- b1777dc: Give each app pkg its own activity-bar mode. App pkgs (Suite, Tasks, …) previously borrowed App mode and their published menu clobbered the shell's main nav; now each pkg owns a dynamic `pkg:<id>` mode — its rail icon highlights when active, the sidebar renders the pkg's menu as that mode's body, and App mode (⌘1) always keeps Home/Sessions/Scratchpads/Todos/Cron. Deep links to `/pkg/<id>/…` re-sync the rail; a persisted mode for a since-uninstalled pkg reconciles back to App once the kernel snapshot loads (shell-store persist v13→14, migration preserves pkg modes). The iyke `/iyke/mode` endpoint accepts `pkg:` modes, and its stale Rust validator (which silently rejected `pkgs`/`ngwa`/`artifact-grid`) now mirrors the live core-mode set.
- b1777dc: Full-domain local-store schema gap-fill: embed migrations 0032–0041 (pure-ETL drift fix, `latest_account_balances` view + deterministic id-DESC tie-break, the 14 remaining business tables down-mapped from live Supabase introspection, and `content_performance_history`), bringing the embedded runner to 41 migrations and in line with the canonical ikenga.db. Also hide `visibility: hidden` registry entries (dev/test fixtures + scaffolds) from the default pkg catalog — they stay installable by exact name and keep update detection.

## 0.2.3

### Patch Changes

- Fix the Windows release build failing to compile (E0308 in `screenshot.rs`): the `#[cfg(target_os = "windows")]` window-capture branch passed the `CaptureOutcome` enum straight to `write_capture`, which expects a `CaptureResult`. Unwrap it via the same match the pane path uses (`Ok` → bytes; `Err`/`NativeCrop` → error). Windows-only regression from the 0.2.2 native-crop screenshot change — the macOS/Linux build legs couldn't catch it because the branch is `cfg`-gated, so CI is the only gate.

## 0.2.2

### Patch Changes

- Harden pane/pin screenshot capture so it can no longer freeze or crash the WebKitGTK renderer. Pane capture now prefers a native window-crop (capture the window via the OS tool, crop to the pane's rect with the `image` crate) and only falls back to the synchronous `modern-screenshot` DOM clone when the pane has its own off-screen content — and that fallback is gated by a node-count ceiling that declines cleanly instead of attempting a clone large enough to trip the JSC watchdog. Native-crop validates the captured PNG against the window's outer size before trusting the crop and caches an "unreliable" verdict per compositor (e.g. focus-dependent `gnome-screenshot -w`) so later captures skip the doomed probe. Also: Windows window-capture now falls back to the FE path instead of hard-erroring; the iyke screenshot CLI timeout is raised 15s→70s; and a dropped `log::warn!` in the global-shortcut registration is switched to `tracing::warn!`.
- Slim install size: stop bundling the ~89 MB Bun runtime in release artifacts (deb/AppImage/dmg/nsis) and resolve it at runtime instead (env `IKENGA_BUN_PATH` → version-gated system `bun` ≥ 1.3.14 → cached fetched bun with SHA-pin → post-launch background fetch with a progress chip; sha256-verified before unzip, no-strike park while fetching). Add `[profile.release]` strip + thin LTO so the binary itself is smaller across every target. The app boots and runs without bun; only bun-backed sidecars wait for the background fetch. Offline/air-gapped installs documented (system bun, drop-in binary, `IKENGA_BUN_PATH`).

## 0.2.1

### Patch Changes

- 1b22238: Slim install size: stop bundling the ~89 MB Bun runtime in release artifacts (deb/AppImage/dmg/nsis) and resolve it at runtime instead (env `IKENGA_BUN_PATH` → version-gated system `bun` ≥ 1.3.14 → cached fetched bun with SHA-pin → post-launch background fetch with a progress chip; sha256-verified before unzip, no-strike park while fetching). Add `[profile.release]` strip + thin LTO so the binary itself is smaller across every target. The app boots and runs without bun; only bun-backed sidecars wait for the background fetch. Offline/air-gapped installs documented (system bun, drop-in binary, `IKENGA_BUN_PATH`).
