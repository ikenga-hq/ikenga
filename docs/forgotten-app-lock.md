# Forgotten app lock

App lock hides Ikenga behind a code. If you forget the code, nobody can reset it from the lock screen, and Ikenga can't send it to you. You can take the lock off from outside Ikenga.

This removes the code and the lock's settings. Your work, your sessions' history and your secrets aren't touched. You can turn the lock on again afterwards with a new code.

## In the desktop app

You need to be signed in to the computer as the person who uses Ikenga.

1. **Quit Ikenga.** Closing the window isn't always enough, and while Ikenga runs it writes the file again.
2. **Delete the file `app-lock.json`** from Ikenga's data folder:

   | System | File |
   |---|---|
   | macOS | `~/Library/Application Support/app.ikenga/app-lock.json` |
   | Windows | `%APPDATA%\app.ikenga\app-lock.json` |
   | Linux | `~/.local/share/app.ikenga/app-lock.json` |

3. **Open Ikenga again.** It opens without the lock.

Delete only that file. The same folder holds your settings and your lists.

If you copied the steps when you turned the lock on, they name the exact file. Settings, Profile and app lock shows it too, while Ikenga is unlocked.

## On an Ikenga server

The lock belongs to your account on the server, so it covers every browser and device you use. Only someone who can sign in to the server as its administrator can take it off.

> Stopping the server closes the open terminals of everyone who uses it. Tell them first.

**A server with accounts**

1. Stop the server, and wait a few seconds for each account's part of it to finish:

   ```bash
   sudo systemctl stop ikenga-server-t1
   ```

2. Delete the lock file of that person's account. Each person has a folder named after their account ID, which they can see in Settings, Profile and app lock, while unlocked:

   ```bash
   sudo rm /opt/ikenga/data/principals/<account-id>/data/app-lock.json
   ```

3. Start the server again:

   ```bash
   sudo systemctl start ikenga-server-t1
   ```

**A server for one person**

```bash
sudo systemctl stop ikenga-server
sudo rm /opt/ikenga/data/app-lock.json
sudo systemctl start ikenga-server
```

These are the paths of a standard install. If the server was started with another `--data-dir`, look there instead.

## What the lock is for

It keeps someone who walks up to your screen from seeing or using Ikenga. It isn't a safe:

- It doesn't stop other people who can sign in to the computer, or programs that run on it. They can delete the file too.
- Your files on disk aren't encrypted by it.
- In the desktop app, a paired phone keeps working while the computer's screen is locked.
- In the desktop app, notifications still show their text while Ikenga is locked.
- Your secrets have their own lock, in Settings, Secrets.
