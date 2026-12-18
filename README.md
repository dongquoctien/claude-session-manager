# claude-session-manager

List and instantly reopen any **Claude Code** conversation across all your
folders — without remembering which directory it lived in.

Claude Code stores every conversation under `~/.claude/projects/<folder>/<id>.jsonl`.
To resume one you normally have to remember the folder, open a terminal, `cd`
there, and run `/resume`. With dozens of folders and hundreds of conversations
that gets painful fast. `csm` lists them all in one place and reopens the one
you pick in a new terminal, in the right directory, already resuming.

![status](https://img.shields.io/badge/status-v0.1.0-d97757) ![license](https://img.shields.io/badge/license-MIT-blue)

CLI, web UI, and a desktop app — favorites, filters, last-prompt preview,
cross-platform launching, and delete-to-trash with restore. See [PLAN.md](./PLAN.md).

It also includes a **live monitor** for token usage, estimated cost, cache
hit-rate, and per-session activity (thinking / writing / running / …) across
every conversation — in the terminal (`csm monitor`) and in the web UI's
**Monitor** tab, which streams updates over Server-Sent Events.

And just for fun: an **Office** view that renders every conversation as a
little SVG character moving between themed rooms based on what the agent is
doing right now — with a central lounge, a TV showing live Recent Activity,
a pinball cabinet that long-idle agents wander over to play, and optional
multilingual chatter (EN / KR / JP / VN) generated on demand by the local
`claude` CLI. Pick **Pro** (open-plan floorplan, walking avatars) or
**Classic** (simple 9-room grid).

### Web UI — Monitor tab

![Monitor web UI](./assets/monitor-web.png)

### Terminal — `csm monitor`

![csm monitor](./assets/monitor-cli.png)

### Web UI — Office tab (Pro)

Six work rooms around a central lounge. Each conversation is an avatar; the
TV shows Recent Activity; the pinball cabinet in the corner takes the
longest-idle agents while everyone else hangs around the meeting table and
sofa. Speech bubbles cycle through real activity lines and multilingual
banter.

![Office Pro view](./assets/office-pro.png)

### Web UI — Office tab (Classic)

Same data, simpler picture: a 3×3 grid of rooms, one card per activity.
Toggle between Pro and Classic from the segmented control at the top right
of the Office tab.

![Office Classic view](./assets/office-classic.png)

## Download

**Windows:** grab the installer from the
[latest release](https://github.com/dongquoctien/claude-session-manager/releases/latest)
(`Claude Session Manager Setup *.exe`) and double-click — no Node or terminal
needed.

For the CLI / web UI / other platforms, run from source (below).

## Requirements

- Node.js >= 18
- Claude Code installed (`claude` on your PATH)
- A terminal to open conversations in:
  - **Windows:** Windows Terminal (`wt.exe`) preferred, falls back to PowerShell
  - **macOS:** Terminal.app (via `osascript`)
  - **Linux:** `x-terminal-emulator` (Debian/Ubuntu default-terminal alias)

## Install (local, from source)

```sh
git clone https://github.com/dongquoctien/claude-session-manager
cd claude-session-manager
npm install
```

Run via npm:

```sh
npm run csm -- list
```

Or link the `csm` command globally:

```sh
npm link -w @csm/cli
csm list
```

## Web UI

Prefer a browser over the terminal? Start the local web UI:

```sh
npm run web                 # starts the agent and opens your browser
# or: node packages/agent/bin/csm-web.js [--port 4777] [--no-open]
```

It serves a searchable, folder-grouped list at `http://127.0.0.1:<port>/`.
Type to filter, click a row (or press Enter) to open that conversation in a
new terminal. Tick **fork** to resume as a new forked session.

The list is **live**: a conversation that is open in a terminal right now
shows a badge — **Running** (working), **Needs input** (waiting on you) or
**Idle** — and the **Running** chip filters to just those. Clicking one that is
already open **switches to its window** (and, in Windows Terminal, to the
exact tab) instead of starting a second `claude` on the same transcript. Fork
still opens a new terminal. Switching windows is Windows-only; elsewhere csm
says it's already open and starts nothing.

**Pin to the side** (pin button, Chrome/Edge): the Sessions list moves into a
small always-on-top window docked to the nearest screen edge, top to bottom
(taller than Chrome lets you drag it on Windows), so you can keep
it beside your terminals. While it's pinned, every conversation you open or
switch to is placed in the space next to it (Windows). Close the floating
window (or click the pin again) to bring the list back into the tab. The
layout is responsive, so the same list also works in a narrow tab or on a
phone.

**New session** (the `+` button, also in the pinned window): start a fresh
`claude` in any folder — no more `cd` + typing the command by hand. Pick one
of your recent folders (every folder you've had a conversation in, newest
first; type to filter, arrow keys + Enter), click **Browse…** for the Windows
folder dialog (it opens where you were last time), or paste a path (Explorer's
"Copy as path" quotes are fine). Optionally give it a **name** (`claude
--name`) so it shows up named in the list and in `/resume`. **Skip permission
prompts** follows the header toggle (`--dangerously-skip-permissions`). While
the list is pinned, the new terminal is placed beside it. The conversation
appears in the list after its first message (Claude Code writes the
transcript then); until then it already counts under **Running**.

**Security:** the agent binds `127.0.0.1` only, requires a per-run token
(embedded in the URL it prints/opens), rejects foreign `Host` headers
(anti DNS-rebind), and `POST /api/open` only accepts a sessionId already
present in the scan — it never takes an arbitrary path or command.
`POST /api/new` is the one route that takes a path: it must be an existing
folder given in full, and the program is always `claude` (with an id csm
generates, plus the optional name and the skip-permissions flag).

## Monitor (tokens, cost & activity)

`csm monitor` (terminal) and the web UI's **Monitor** tab give a live view of
how every conversation is spending tokens:

- **Tokens** — cumulative input / output / cache-write / cache-read.
- **Cost** — *estimated* from token counts × per-model list prices. Claude
  Code's newer transcripts no longer record a cost field, so this is a
  computed estimate, not a billed amount.
- **Cache hit-rate** — `cache_read / (cache_read + input)`. High is good
  (cached context is ~10× cheaper than fresh input); a low rate is flagged.
- **Activity** — derived from the latest transcript entry: `thinking`,
  `writing`, `reading`, `running`, `searching`, `browsing`, `spawning`,
  `waiting`, or `idle`. A session is **active** if it was touched in the last
  60 s.

Metrics are parsed incrementally (mtime + byte-offset cache), so re-scanning
hundreds of conversations on a tight loop only reads the bytes appended since
last time. The web Monitor pushes updates over **Server-Sent Events** as the
`.jsonl` files change; the CLI redraws in an alternate screen buffer (like
`htop`) and only repaints when something actually changed.

> The monitor is read-only observability — it reports usage, it does not cap
> or limit it, and the cost figure is an estimate.

## Desktop app (Electron)

A floating Sessions list for your desktop — no browser or terminal needed:

```sh
npm run desktop             # launch the Electron app
npm run desktop:dist        # build a Windows installer (.exe) into
                            # packages/desktop/release/
```

When the app starts, the list opens with a short start screen while your
conversations, Jira, GitHub and the staging sheet are read (whichever you set
up), then shows everything at once. **Open now** skips the wait.

The desktop app is a **round floating button** that stays on top of
everything, like a chat widget. It shows how many sessions are running, with
an orange dot when one is waiting for you.
- Click → the Sessions list opens next to it (the button becomes an X).
- X, Escape, or opening/switching to a session → it folds back.
- Drag it anywhere; it remembers where.
- Right-click: light/dark theme, move it back to the corner, Quit.
- Terminals opened from it fill the screen next to the button.

It hosts the same local agent and pages as the web UI (port 4778 when free) —
same code, same security model. Monitor and Office are in the web UI
(`npm run web`).

> Note: in a clean monorepo install, the `app-builder-bin` / `electron`
> binaries occasionally fail to unpack on first `npm install` (network).
> If `desktop:dist` reports a missing `app-builder.exe`, run
> `npm install app-builder-bin --no-save --force` once and rebuild. The
> Electron binary can be fetched via `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`.

## Usage (CLI)

```sh
csm list                 # all conversations, grouped by folder, newest first
csm list news-tok        # filter by a query (title / folder / branch / id)
csm list --fav           # only pinned conversations
csm list --recent 3      # only those touched in the last 3 days
csm list --branch main   # only on a given git branch
csm list --running       # only those open in a terminal right now
csm search dashboard     # same as `list <query>`
csm monitor              # live dashboard: tokens, cost, cache, activity (Ctrl+C quits)
csm monitor --active     # only sessions active right now
csm open <id|prefix>     # resume in a new terminal, or switch to it if already open
csm fav <id|prefix>      # pin / unpin a conversation
csm rm <id|prefix>       # move to trash (preview; add --yes to confirm)
csm restore <id|prefix>  # restore a trashed conversation
csm trash                # list trash (--empty [--days N] to purge)
csm help
```

Deleting moves the conversation (its `.jsonl` **and** any `<uuid>/` tool-results
directory) into `~/.claude/.csm-trash/` — nothing is `rm`'d, so you can always
`csm restore` it (or Undo in the web UI). Purge with `csm trash --empty`.

Useful flags:

| Flag | Applies to | Meaning |
|------|-----------|---------|
| `--json` | list/search/monitor | machine-readable output |
| `--active` | monitor | only show currently-active sessions |
| `--once` | monitor | print one frame and exit (no live loop) |
| `--interval <ms>` | monitor | refresh interval, min 250 (default 2000) |
| `--limit <n>` | list/search | cap number of rows |
| `--fav` | list | only favorites |
| `--running` | list | only conversations open in a terminal right now |
| `--recent [days]` | list | only the last N days (default 7) |
| `--branch <name>` | list | only this git branch |
| `--hide-missing` | list | hide conversations whose folder is gone |
| `--dry-run` | open | print the launch command, don't run it |
| `--fork` | open | resume with `--fork-session` (new id, keeps history); always a new terminal |
| `--safe` | open | keep permission prompts (skip is on by default) |
| `--terminal <wt\|powershell>` | open | force a terminal (default: auto) |
| `--folder <slug-substr>` | open/fav/rm | pick a copy by folder when one id exists in two folders (worktree duplicates) |
| `--yes` / `-y` | rm | actually move to trash (without it, just previews) |
| `--empty` | trash | purge trash (`--days N` to only purge older than N days) |

Favorites are stored in `~/.claude/csm-state.json` and shared between the CLI
and the web UI.

## How titles are resolved

About 30% of conversations have no AI-generated title, so `csm` falls back in
order: **your `/rename` name → aiTitle → last prompt → first user message →
"Untitled · <date>"**.
Harness-injected text (command wrappers, system reminders) is ignored so it
never becomes a title.

## How it finds & opens conversations

- Scans every `*.jsonl` under `~/.claude/projects` (honors `CLAUDE_CONFIG_DIR`).
- The picker reads only the head of each file (streaming, capped) so even
  50 MB+ conversations don't slow it down — full scan of ~270 files runs in
  ~250 ms. The monitor additionally streams whole files to total tokens/cost,
  but caches by mtime + byte offset so repeats stay fast.
- Reads the real `cwd` and `gitBranch` recorded inside each conversation, so it
  opens the exact folder/worktree (it does **not** guess from the folder name).
- Conversations whose folder no longer exists are flagged as `(missing)`.
- "Open right now" comes from Claude Code's own registry of running processes
  (`~/.claude/sessions/<pid>.json`), checked against the live process list.
  The web UI follows it over a small dedicated feed (`/api/live`), separate
  from the heavier Monitor stream, so keeping the list live costs next to
  nothing.
- Switching to a running conversation (Windows) finds the terminal window
  that owns that process's console, picks the tab, restores and focuses it —
  a short built-in PowerShell script, nothing to install. If Windows refuses
  to hand over focus, the window's taskbar button flashes instead.
- A new session is started as `claude --session-id <id>` with an id csm picks
  up front, so it is recognised the moment it registers as running (and can be
  placed beside the pinned list) — before any transcript exists.

## License

MIT
