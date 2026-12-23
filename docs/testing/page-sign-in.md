# Staying signed in to a package's page: what to try on Windows and a Mac

Linux was tried for real; these two couldn't be. About ten minutes. You need a
package that shows a web page you can sign in to.

To make one: a folder with this `manifest.json` (put your site in twice), then
`ikenga dev <the folder>`. Open `/pkg/com.test.portal` in a pane.

```json
{
  "id": "com.test.portal", "name": "Portal", "version": "0.1.0",
  "ikenga_api": "4", "kind": "embedded",
  "author": { "name": "test", "key": "test" },
  "capabilities": { "webview": {
    "child_webviews": true, "partitions": ["default"],
    "allowed_origins": ["https://your.site"] } },
  "ui": { "routes": [
    { "path": "/", "kind": "webview", "source": "https://your.site/" } ] },
  "permissions": { "shell.execute": [], "fs.read": [], "fs.write": [],
    "net": [], "supabase.tables": [], "vault.keys": [] }
}
```

## Both

1. Open the page and sign in. Restart Ikenga: you are still signed in.
2. Press the key in the pane's toolbar. The page moves aside and the whole menu
   shows. Close it: the page is back. Do the same with the `⋯` menu and with the
   command palette.
3. *Sign out now*. The page loads again, signed out. Restart: still signed out.
4. Sign in, and open the page in a second pane. *Sign out now* in one: both load
   again, signed out.

## Mac

5. On macOS 14 or later, the menu has *Sign out now* and no choices.
6. On macOS 13, *Sign out now* says that it needs macOS 14 or later. The page
   stays signed in, and Ikenga keeps its own settings and layout.

## Windows

5. Sign in and choose *Sign out when Ikenga closes*. Close Ikenga and open it
   again: you are signed out.
6. Sign in. In Task Manager, end `ikenga-desktop.exe`, and start it again at once:
   you are signed out, or the page says that you couldn't be and isn't opened. It
   must never open signed in without saying so.
7. Sign in and choose *Ask each time*. Restart: the page isn't loaded, and you are
   asked. *Stay signed in*: you are. Close the tab and open the page: you aren't
   asked again.
8. Restart, and answer *Sign out*: you are signed out.
