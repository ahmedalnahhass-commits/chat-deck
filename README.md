<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="Chat Deck icon" />
</p>

<h1 align="center">Chat Deck for Orca</h1>

<p align="center">
  A clean, unified sidebar deck for all your <strong>Orca</strong> chats, bots, and scheduled automations across your local machine and paired remote servers.
</p>

## Why Chat Deck
- **Never loses open chats inside `Done`:** Orca reports any idle agent turn as `done`. Chat Deck reads the real state instead:
  - **Waiting:** Chats with an open question/approval card, a direct question in the last reply, or recent activity within the last hour.
  - **Follow-up:** Open chats that have gone quiet, kept visible until you mark them **Done** or close them.
  - **Working:** Actively running turns with subtle live indicators.
  - **Done:** Reserved strictly for chats you explicitly mark **Done** (and they reappear automatically if new activity arrives).
- **Works Local-only, Remote-only, or Dual mode:**
  - Single machine? Clean, zero-clutter layout with no extra bars.
  - Local + paired servers? An adaptive machine switcher (`All` / `Local` / `<Server>`, collapsing to a selector for 3+ machines or narrow sidebars) filters every tab, counter, and project cleanly without colliding same-named projects across machines.
  - If a paired server drops, its last known chats stay visible with a per-machine `Reconnecting` status while healthy machines stay `Live`.
- **Three focused views:**
  - **Status:** Grouped by `Working now`, `Waiting for you`, `Needs follow-up`, and `Done`.
  - **Projects:** One card per project, ordered by urgency, with finished projects packed into interlocking tiles at the bottom.
  - **Scheduled:** All Orca scheduled automations across your hosts, showing latest run status (`Needs review`, `Auto-fixed`, `Succeeded`, `Scheduled`), next run time, and **Open last run**.
- **Exact tab jump & active highlight:**
  - **Open** jumps straight to the project and exact chat tab, including on paired remote Orca servers.
  - The chat currently open in Orca is lit from above with a `You're here` pill.
- **Safe instant close + optional wrap-up:**
  - **Close -> Close tab** closes the tab immediately with zero prompts and zero tokens.
  - **Close -> Wrap up & close** sends your configurable summary prompt, waits for the turn to finish (`orca agent wait`), and then closes the tab.
- **Bots, projects, and worktrees at a glance:** Shows Orca's own project badge colors and uploaded icons, repo worktree names (searchable), and real titles for Orca bot chats.
- **BiDi / RTL & adaptive layout:** Clean English UI with Unicode BiDi isolation for Arabic/RTL and mixed-language titles, dark and light themes, and responsive layout down to narrow sidebars (`200px`).
- **Marks survive reinstalls:** `Done`, `Later`, and `↑ Waiting` marks are stored locally in `~/.chat-deck/marks.json` (chat IDs and timestamps only).

## Install in Orca
1. Open **Orca** on your desktop (Windows, macOS, or Linux).
2. Go to **Settings -> Plugins -> + Add plugin -> From a Git URL...** (or install from the Orca Community Directory once listed).
3. Paste:
   ```
   https://github.com/ahmedalnahhass-commits/chat-deck
   ```
4. Review and approve the plugin, then open **Chat Deck** from the right sidebar.

## Settings
Open **Settings -> Plugins -> Chat Deck** to customize:
- **Machines to scan (`hostScope`):** `All machines (Local + paired servers)`, `Local machine only`, or `Paired servers only`.
- **Hidden machines:** Comma-separated paired server names to exclude.
- **Hidden projects:** Comma-separated project names to hide.
- **Wrap-up prompt:** Prompt sent only when you choose **Wrap up & close**.
- **Auto-refresh interval:** Background polling interval in seconds (`0` disables).
- **Motion:** Toggle animations (respects your OS reduced-motion preference).

## Transparency & Execution Mode
Chat Deck runs as a `trusted-worker` with `storage:own` and `settings:own` capabilities:
- **Reads** use the official `orca` CLI (`environment list`, `agent list`, `agent read`, `repo list`, `bot list`, `bot chats`, `automations list`).
- **Tab jump, active-tab tracking, and tab close** use Orca's local/paired runtime RPCs until Orca ships official plugin navigation and tab-close APIs ([stablyai/orca#63525](https://github.com/stablyai/orca/pull/63525)).
- **No telemetry, no external servers, no AI tokens** unless you explicitly click **Wrap up & close**.

## License
MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
