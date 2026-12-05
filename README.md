# discord-shell

This project is not affiliated with Discord. It is a single-purpose browser for the Discord web client (not the desktop client), with some minor cosmetic changes to how the page is displayed.

A frameless Windows window around the official Discord web app (`discord.com/app`), with collapsible server and channel lists and no minimum window size.

It is an Electron shell. Discord's own page runs unmodified: the shell injects CSS only, never script, and never touches the account token or the API. Its own control lives in a separate view drawn over the page.

## Install or update

From WSL:

    bash scripts/install.sh

This installs to `%LOCALAPPDATA%\Programs\discord-shell` and writes a Start Menu shortcut named "Discord Shell". Run it again after editing anything under `app/`; that is safe while the app is open, and a reload (Ctrl+R) picks up CSS changes.

The Electron version is pinned in `scripts/install.sh`. To move to a newer release, close the app and run:

    ELECTRON_VERSION=x.y.z bash scripts/install.sh

## Controls

| Key | Action |
| --- | --- |
| Ctrl+1 | Show or hide the server list |
| Ctrl+2 | Show or hide the channel list |
| Ctrl+= / Ctrl+- / Ctrl+0 | Zoom in / out / reset |
| Ctrl+R or F5 | Reload |
| F12 | Developer tools |

The small diagram of the window at the left end of the top bar shows and toggles the lists: click its first cell for the server list, its second for the channel list. A filled cell means that list is shown. Right-clicking the top bar opens all of the actions as a menu. Drag the top bar to move the window.

In a voice channel whose chat drawer would float over the call, the chat sits below the call instead; drag the grip at the call's bottom-right corner to move the boundary between them.

## Screen share audio

A shared window carries the sound of that window's application only. A shared screen carries everything Windows plays except the shell's own sound, so the voice call stays out of the stream. If the window's application cannot be found, its share falls back to the screen's audio.

## Layout

- `app/main.js`: the shell (window, hotkeys, permissions, stylesheet injection).
- `app/controls/`: the layout map at the left end of the top bar (the shell's own page, with its preload).
- `app/css/base.css`: always applied (drag strip, room in the top bar for the window controls).
- `app/css/voice-chat-below.css`: always applied (a voice channel's floating chat drawer placed below the call).
- `app/css/servers-collapsed.css`, `app/css/channels-collapsed.css`: applied while the matching list is hidden.
- `scripts/install.sh`: installer and updater.
- `scripts/smoke.sh`, `scripts/smoke.js`: smoke test.

The stylesheets match Discord's hashed class names by prefix (`sidebarList_…`). If Discord renames a class, the matching rule stops applying; fix the selector in the CSS file.

Window position, zoom and collapse state are kept in `%APPDATA%\discord-shell\state.json`; the log is `shell.log` beside it.

## Smoke test

    bash scripts/smoke.sh

Opens the shell on Discord's login page with a throwaway profile for about 30 seconds and checks page load, hotkeys, clicks on the layout map, stylesheet injection and removal, zoom, drag regions and the window controls. It runs the files in this repo on its own copy of the runtime, so the installed app can stay open. It does not sign in, so it cannot check the selectors against Discord's signed-in layout.
