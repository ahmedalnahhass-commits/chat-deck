<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="Chat Deck icon" />
</p>

<h1 align="center">Chat Deck for Orca</h1>

<p align="center">
  A clean, unified sidebar deck for all your <strong>Orca</strong> chats and scheduled automations across your local machine and paired remote servers.
</p>

## Features
- **Three views:**
  - **Status:** `Waiting` (needs your decision/approval, including any chat showing a question card, or a chat with activity in the last hour), `Follow-up` (all other open chats), `Working` (actively running), and `Done` (only chats with a saved handoff or explicitly marked Done by you).
  - **Projects:** One card per project, sorted by what is happening: running first, then waiting for you (opened for you), then follow-up, with finished projects as small tiles at the bottom.
  - **Scheduled:** All Orca scheduled automations across your hosts, showing latest run status (`Needs review`, `Auto-fixed`, `Succeeded`, `Scheduled`), next run time, and **Open last run**.
- **No accidental auto-closing:** Open chats are never guessed as `Done` just because they are old. They stay in `Follow-up` until you mark them **Done**, run **Close**, or **Cancel** them.
- **One-click jump (`Open`):** Switches the desktop window directly to the chat's project and exact tab, including across paired remote Orca servers.
- **See where you are:** The chat open in Orca is lit by a soft white light from above and carries a `You're here` pill beside its text. In Projects, a closed project holding that chat is lit the same way.
- **Projects and worktrees at a glance:** In Status and Scheduled, every row starts with its project's name in the project's own Orca color, with its uploaded icon. Repo chats also show their worktree name above the title (and search matches it too).
- **Motion with a purpose:** Working chats pulse, and a chat glides to its new section when its status changes. Motion stops while the panel is hidden, follows your system's reduced-motion preference, and has its own switch in Settings.
- **Fits any width:** The layout adapts to the panel's width, in dark and light themes.
- **Steady when a server drops:** If a paired server stops answering, its last known chats stay on screen and the header shows `Reconnecting` until it is back. Diagnostics keeps the recent read problems.
- **Bots stand out:** Chats of your Orca bots show a bot icon, the bot's name on the badge, and each chat's own title.
- **One-click update:** An `Update to x.y.z` button appears when a new version is published. Chat Deck reads its public version tags on GitHub to check, and sends nothing about you or your chats.
- **Marks survive a reinstall:** `Done`, `Later` and `Waiting` marks are backed up in `.chat-deck/marks.json` in your home folder (chat IDs only), and copied next to the bot status file when one is set, so a follow-up bot can respect them.
- **Clear actions per chat:**
  - **Open:** Jump straight to the project and chat tab.
  - **Later / ↑ Waiting:** Move a `Waiting` chat to `Follow-up` for when you have time, or any `Follow-up` chat up to `Waiting`. Your choice holds until the chat has new activity.
  - **Done / Reopen:** Park a chat in the collapsed `Done` section without closing its tab (automatically reappears if new activity arrives).
  - **Close:** Sends your configurable handoff prompt, waits for the turn to finish cleanly (`orca agent wait`), and closes the tab once saved.
  - **Cancel (`×`):** Sends a cancellation notice and closes the tab.
- **BiDi / RTL friendly:** Clean English UI with Unicode BiDi isolation so Arabic and mixed-language titles and summaries render cleanly without colliding with badges or buttons.
- **Optional Bot Sync:** Point `statusFilePath` in Settings to a follow-up bot's `status.json` for AI-curated summaries, memory-only follow-up items, and automation auto-remediation logs. Works standalone without any bot.

## Install in Orca
1. Open **Orca** on your desktop (**Local** host).
2. Go to **Settings -> Plugins -> + Add plugin -> From a Git URL...**
3. Paste:
   ```
   https://github.com/ahmedalnahhass-commits/chat-deck
   ```
4. Enable and approve the plugin, then open **Chat Deck** from the right sidebar.

## Settings
Open **Settings -> Plugins -> Chat Deck** to customize:
- **Hidden projects:** Comma-separated project names to hide.
- **Bot status JSON path:** Optional local path to `status.json`.
- **Include local machine chats:** Show local chats alongside paired servers.
- **Close & handoff prompt / Cancel prompt:** Customize the messages sent before closing tabs.
- **Auto-refresh interval:** Background polling interval in seconds (`0` disables).
- **Motion:** Turn animations on or off.

## License
MIT. Parts of the paired-host navigation technique in `src/paired.ts` are adapted from `orca-nagne-custom` (MIT License, Copyright (c) 2026 nagne).
