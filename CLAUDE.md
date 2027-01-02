# CLAUDE.md

Guidance for working in this repo. Read before making changes.

## What this is

`claude-session-manager` lists every Claude Code conversation under
`~/.claude/projects` and reopens the picked one in a new terminal, already
resuming, in the right directory. Ships as a CLI (`csm`), a local web UI, and
an Electron desktop app (a floating widget: round button + Sessions list).

## Architecture

npm **workspaces monorepo**, plain **ESM JavaScript** (no TypeScript build, no
bundler — keep it that way; it runs directly on Node).

```
packages/
  core/     @csm/core  — scan/parse .jsonl, titles, launcher, favorites, trash,
                         live sessions + switch-to-window (open.js),
                         new session in a chosen folder (newSession.js,
                         folderPicker.js), Jira tasks (settings.js,
                         tasks.js, branchHistory.js, jira.js, secrets.js,
                         github.js, nextStep.js, reviewLog.js),
                         GitHub activity (ghActivity.js),
                         staging sheet (excel.js, stagingSheet.js,
                         workbookLink.js, gitPushed.js,
                         read without Excel: xlsx.js),
                         deploys per environment (deploys.js, envCommits.js),
                         can a PR be posted (prGates.js),
                         review posts in the team chat (teamChat.js),
                         which conversation sent one (chatSends.js),
                         "From Jira" queue
                         (queue.js), Today's plan (plan.js),
                         terminal colours (terminalTheme.js),
                         update check (update.js),
                         where a task is: DEV / STG / PR / PROD (progress.js),
                         which terminal is in front (frontWindow.js),
                         Jira comments: QA results + questions
                         (jiraComments.js), Claude reading one
                         (claudeRead.js),
                         Claude Code on this computer (claudeCli.js),
                         Auto: checklist, day list, ticket files,
                         results (auto.js) + its hook (autoGuard.js),
                         quiet mode: no reads by itself (quiet.js)
  cli/      @csm/cli   — `csm` bin (list/search/open/fav/rm/restore/trash)
  agent/    @csm/agent — zero-dep node:http server + static web UI host
  ui/       @csm/ui    — static HTML/JS/CSS (inline Lucide SVG icons);
                         tasks.js = Tasks layout, task chips, Link + Task
                         settings dialogs (ES module imported by app.js);
                         plan.js = Today's plan popup + filter;
                         activity.js = GitHub activity bell + popup;
                         staging.js = staging sheet chip, popup, dialogs;
                         deploys.js = deploy details popup, filter;
                         batch.js = Select tasks: post PRs, ask QA, merge;
                         posts.js = review posts in a PR's details, the
                         Review post filter;
                         progress.js = a task's progress bar, the line
                         under it, its popup;
                         cardView.js = Task settings › Cards (parts of a card shown);
                         due.js = a task's due date chip + the Due filter;
                         front.js = mark / scroll to the terminal in front;
                         toTop.js = the Back to top button;
                         settingsTabs.js = the tabs of Task settings;
                         startup.js = the desktop app's start screen;
                         comments.js = Task settings › Notify ›
                         Jira comments (people, roles, commands);
                         auto.js = Auto: the tab of Today's plan, the strips on the
                         Tasks layout, card chip + line, log, history, Task settings › Auto;
                         claude.js = "Claude Code is not installed" strip + dialog;
                         setup.js = Set up csm dialog + Export setup pack;
                         quiet.js = quiet mode: strip, switch, days
  desktop/  @csm/desktop — Electron app = the floating widget only: starts the
                         agent, shows its pages (widget.js, widgetLayout.js,
                         ghToast.js = GitHub notification text,
                         msSession.js + msUrls.js = SharePoint sign-in
                         for the staging sheet)
```

`cli`, `agent`, `desktop` all `import` from `core`. The desktop app reuses the
**exact** agent + web UI pages — it hosts the agent (port 4778, else a free
one) and shows the widget; it has no main window (Monitor/Office are web only).

## Commands

```sh
npm install              # workspaces
npm test                 # node --test across packages
npm run csm -- <args>    # CLI
npm run web              # web UI (agent + browser)
npm run desktop          # Electron app (dev)
npm run desktop:dist     # build Windows .exe installer
```

## Data model (verified facts — don't re-derive)

- A conversation = `~/.claude/projects/<slug>/<uuid>.jsonl`.
- ~1 in 5 also has a sibling dir `<slug>/<uuid>/` (`tool-results/`, can be MB).
  **Any delete must move both.**
- The folder `<slug>` is a lossy encoding of the cwd — never decode it back;
  read the real `cwd`/`gitBranch` from inside the `.jsonl`.
- **A session UUID is NOT unique across slugs.** When a conversation is started
  in a git worktree then continued in the main repo, Claude Code leaves the
  *same* `<uuid>.jsonl` under both slugs — typically a tiny stub (~119 B, dead
  worktree) plus the real transcript (MB+, live folder). So `findSession` keys
  on id **and** disambiguates: same-UUID hits auto-prefer the live/larger/newer
  copy (`preferReal`), and only *distinct* ids sharing a prefix are `ambiguous`.
  Callers can pin a copy with `opts.slug` (CLI `--folder`, web sends
  `projectSlug` on open/delete) so the wrong file is never opened or trashed.
- **`gitBranch` changes over a conversation's life** (user checks out other
  branches mid-session). Claude Code's `/resume` shows the LATEST branch, so we
  read it from the file TAIL (`readTail`), not the head — the head branch
  is the oldest. Using the head made web disagree with `/resume`.
- **`gitBranch` is the branch of the folder claude was STARTED in.** A
  session that `cd`s into a worktree keeps writing that branch: one wrote
  `develop` on 471 records whose `cwd` was `.claude\worktree\<task>-…`.
  So where the work happened is in the `cwd` history too
  (`branchHistory.js` collects both, cache format v2).
- `aiTitle` may sit deep in the file; `lastPrompt` around line ~16. The parser
  streams the head, capped (`MAX_HEAD_LINES`), so 50MB+ files stay fast.
- ~30% of conversations have no `aiTitle` → 5-tier title fallback
  (`customName → aiTitle → lastPrompt → first user msg → "Untitled · date"`);
  harness wrappers (`<local-command-stdout>`, `<command-name>`, …) are filtered.
- **`/rename` writes `{"type":"custom-title","customTitle":…}` into the
  `.jsonl`** (plus an `agent-name` record, which also mirrors AI titles — don't
  use it). Renaming again appends a new record, so the **latest** wins, and
  Claude Code keeps re-appending the current one near EOF (measured ≤ ~33KB
  from the end), while the first one can be 88k+ lines in. So the parser reads
  it from the **tail** (same pass as `gitBranch`), head as fallback. It's the
  top `customName` title tier.
- **`~/.claude/sessions/<pid>.json` `name` is mostly NOT a rename.** Every live
  process gets a `name`; `nameSource: "derived"` is auto-generated from the
  folder (`oh-api-08`, `claude-session-manager-10`). Only `nameSource: "user"`
  is a `/rename`. `sessionNames.js` keeps just those, keyed by the `sessionId`
  *inside* the file (PIDs recycle; latest `updatedAt` wins), as a fallback
  after the `.jsonl` title. Reading every `name` there was a bug: derived names
  replaced real titles.
- **`~/.claude/sessions/` is the registry of RUNNING processes** → the source
  of "open right now" (`liveSessions.js`). One `<pid>.json` per running
  interactive `claude`: `sessionId`, `status` (`busy` | `idle` | `waiting`,
  absent for the first second of startup), `waitingFor`, `statusUpdatedAt`,
  `promptedAt` (the user's last prompt to it), `kind`, `entrypoint`. Removed on a normal exit, but **left behind when the
  process is killed** (verified: `Stop-Process -Force`) — so liveness is
  "file exists AND PID alive". `procStart` is the process creation time as a
  Windows FILETIME, equal to the real creation time to the 100ns; it's the
  PID-reuse guard (`verifyLiveSessions`: one PowerShell call per new process,
  cached; FILETIMEs exceed 2^53 → compare as BigInt).
- **A `claude` started from inside another Claude session is a "child
  session"**: it inherits `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`,
  `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_PID`…, and then
  saves NO transcript and is NOT registered in `~/.claude/sessions`.
  `launchEnv()` strips exactly those markers (never all `CLAUDE_CODE_*`: user
  config like `CLAUDE_CODE_GIT_BASH_PATH` must survive). Windows Terminal hands
  the caller's env to the new tab, so stripping at spawn is enough.
- Honors `CLAUDE_CONFIG_DIR` (tests rely on this to use a temp dir).

## Launcher gotchas (hard-won — keep the fixes)

- **`wt` needs `--`:** `wt -d <cwd> -- claude --resume <id>`. Without `--`, wt
  parses claude's flags as its own and claude launches without `--resume`.
- **wt splits on `;` even after `--`** (a `;` starts another command/tab).
  Every wt arg goes through `wtEscape` (`;` → `\;`); verified that `x\;y`
  arrives as `x;y` and a start folder `semi;colon` opens correctly. A `"`
  does NOT survive wt's re-quoting (`quo"te` → `quote`), so session names
  are stripped of quotes (`cleanSessionName`).
- **`claude --resume` needs the FULL UUID**, not a prefix/title. The CLI/agent
  resolve prefix → UUID before launching; never pass a prefix to claude.
- **wt.exe detection:** it's a 0-byte App Execution Alias under WindowsApps, so
  `fs.existsSync` is false even though it runs — trust `where.exe` exit status.
- **Sessions as tabs of one window** (Task settings › App › Terminal
  window, the widget's menu; `settings.terminalTabs`, off by default):
  `wt -w csm [--pos=x,y] new-tab -d <cwd> … -- claude …` (`-w` and `--pos`
  are wt's options, `new-tab` the command they apply to). A NAMED window:
  the first call creates it, every later one adds a tab to it and brings it
  to the front; the user's other WT windows are never used (`-w 0` / `last`
  would drop claude into whichever window was used last). `--pos` only
  counts when the call creates the window; placement moves it anyway.
  Verified on WT 1.25 through `launch` + `placeLaunched`: two launches →
  one window, 2 tabs, placed in the second rect, in front. Switching and
  "follow the terminal in front" already handle several claude tabs in one
  window.
- **Color:** the spawned child inherits env; strip `NO_COLOR`/`CLICOLOR`
  (`colorEnv()`) or claude renders colorless.
- `--dangerously-skip-permissions` is ON by default (CLI `--safe` opts out;
  web "skip perms" toggle).
- Cross-platform: `terminal` can be `wt|powershell|macos|linux|auto`.
- **Open = switch if already running** (`open.js`, shared by CLI + agent):
  live → `focusSessionWindow`; not live / `gone` / `stale` → launch; `fork`
  always launches (new id). If the window can't be raised (`no-window`,
  non-Windows, error) it returns `running` and spawns NOTHING — never a second
  `claude` on one transcript. Live state is read fresh at open time, not from
  the 3s scan cache. The session itself is looked up in the LAST scan
  whatever its age (`findForAction`; rescan only if the id is missing or its
  file is gone) — a rescan on every click cost ~200ms.

## New session in a chosen folder (`core/newSession.js`, `/api/new`)

The web UI's `+` (also in the pinned window) starts a NEW conversation — what
`cd <folder>` + `claude --dangerously-skip-permissions` does by hand. Verified:
- **csm picks the id: `claude --session-id <uuid> [--name <name>]`.** The
  registry entry then carries that `sessionId` (and the name, with
  `nameSource: "user"`) as soon as claude has started, so the Running count
  (and the registry fallback of placement) work before any transcript
  exists. **No `.jsonl` is written until the first message** — the
  row appears in the list only then.
- **Registration is late — don't wait for it to place a window.** claude
  writes its registry file only once startup is done (~0.7s normally, 27s
  measured once with MCP servers timing out) and, in a folder it has never
  seen, only after the user answers its **"trust this folder?"** prompt —
  shown even with `--dangerously-skip-permissions`. So `placeLaunched` finds
  the new process by the session id on its command line (`--resume <id>` /
  `--session-id <id>`, WMI via `[wmisearcher]`, created after the launch;
  wt/OpenConsole skipped) and places it as soon as it exists (~0.6–0.9s after
  the click, verified also while the trust prompt waits). Registry-based
  `placeWhenLive` (90s) is only the fallback. Fork works too (the forked
  process still carries the original id; older processes are filtered out).
- **No jump:** the dock call returns the top-left of the free area beside the
  pinned list (`FreeOrigin`); the agent keeps it (`pipFree`) and launches
  pinned terminals with `wt --pos=x,y` (one argument: a negative x must not
  look like a flag; verified wt honours it), so the window appears in place
  and is then only resized to fit.
- Folder input: full path only (Windows: drive or UNC — a bare `\x` would mean
  "the agent's drive"), must exist and be a directory; `"…"` from Explorer's
  "Copy as path" and a leading `~` are accepted. Recent folders = distinct
  `cwd` of scanned conversations whose folder still exists (case-insensitive
  on Windows), newest first.
- **Folder dialog (`core/folderPicker.js`, `/api/folders/pick`):** a browser
  can't return a real folder path, so the agent shows the Windows
  IFileOpenDialog (`FOS_PICKFOLDERS`) via PowerShell + Add-Type, on its own
  STA thread. From the background agent it opens **in front, focused and
  topmost** (also above the pinned PiP window) because it is owned by an
  invisible TopMost WinForms form that is first pulled to the foreground
  (same AttachThreadInput / Alt-tap trick as focus.js). The dialog opens with
  its corner at the owner, so a WinForms timer (runs inside the modal loop)
  centers it on the work area of the monitor under the mouse. Result is
  printed as base64(UTF-8 JSON) — a Vietnamese folder name survives the
  console code page. One dialog at a time (`busy`); killed after 10 min.

## Switching to a running session (Windows, `core/focus.js`)

Hard-won, verified on real windows — keep it:
- **PID → window: `AttachConsole(pid)` + `GetConsoleWindow()`.** Under WT that
  is a `PseudoConsoleWindow` whose `GA_ROOTOWNER` is the exact
  `CASCADIA_HOSTING_WINDOW_CLASS` window. Do NOT use the parent PID's main
  window: one `WindowsTerminal.exe` hosts many windows.
- **Tab: title marker.** While attached, `SetConsoleTitle(<unique marker>)`,
  find the WT tab with that name via UI Automation, `SelectionItemPattern
  .Select()`, then restore the title. Exact even when tabs share a title
  (fresh sessions are all "Claude Code"). Title matching is only a fallback.
- **Foreground lock:** `SetForegroundWindow` → `AttachThreadInput` → Alt-tap,
  then `FlashWindowEx` (`flashed`). Works from the background agent (web UI);
  the desktop app's helper is a child of the foreground Electron process.
- **How the helpers run (`core/powershell.js`):** `powershell.exe
  -EncodedCommand <tiny bootstrap>` (absolute `%SystemRoot%` path, no temp
  file, no execution-policy issue) that reads the real script from **stdin**
  as base64 UTF-8. The script used to BE the `-EncodedCommand` (UTF-16 +
  base64 = 2.7 bytes/char): with its embedded C# it was 32,200 of Windows'
  32,767-char command-line limit, and a ~70-char Vietnamese title overflowed
  it (spawn ENAMETOOLONG → "couldn't bring up"). Titles go into the script
  only as base64 literals, so they can't inject code. Nothing is written to
  stdout while attached to the target console.
- **Speed (measured, warm):** ~0.35–0.4s from click to the window in front,
  of which ~0.2s is just PowerShell starting (unavoidable without a resident
  process — deliberately not done). What made it 0.8–1s before:
  - `Add-Type -TypeDefinition` runs the C# compiler every call (~150ms per
    type). `psUseType`/`Use-CsmType` compile once into
    `%TEMP%\csm-ps\<Type>-<sha>.dll` and then `Assembly.LoadFrom` it (~12ms);
    an edited type gets a new hash, older builds are deleted on compile.
  - Cmdlets that auto-load a module: `ConvertFrom-Json` ~100ms (Utility),
    `Get-Process` ~45ms (Management); also ConvertTo-Json, New-Object,
    Start-Sleep, Get-Date, Join-Path, `Add-Type -AssemblyName`. The hot path
    uses .NET only (a test enforces it); the JSON result is built by hand.
  - **PowerShell names are case-insensitive:** a loop variable `$p` IS the
    params object `$P` (that bug broke the launched-process search once).
- The PID comes from the registry, never from the client request.

## Pinned Sessions window (web, Chrome/Edge — `core/dock.js`, "Pin" button)

The Sessions list can float in a Document Picture-in-Picture window pinned to
a screen edge; terminals opened/switched to go in the space beside it
(`/api/open` with `place: true`). Verified on Chrome 157 — keep these:
- **Finding the PiP window natively:** a visible, **topmost**
  `Chrome_WidgetWin_*` window whose title is **exactly** the page `<title>`
  (`PIP_WINDOW_TITLE`, a test keeps it in sync with index.html). The title is
  fixed at creation: later `document.title` changes (opener or PiP doc) never
  reach it, so a per-window marker is impossible. ≠1 match → touch nothing.
- **Chrome caps PiP height at 80% of the screen** (`requestWindow` and edge
  drags), via its answer to WM_WINDOWPOSCHANGING/WM_GETMINMAXINFO. Docking
  resizes it with **`SWP_NOSENDCHANGING`**, which skips that: the PiP then
  spans the whole work area, Chrome renders it at that size and keeps it when
  the window is moved (verified: 1032px of a 1032px work area). Dragging an
  edge by hand still goes through Chrome and stays capped — re-pin to get the
  full height back.
- **First move races Chrome:** right after opening, Chrome is still settling
  the initial bounds and overrode ours (~60px off the edge). `dockPipWindow`
  re-checks and re-places until it stays flush.
- Dock side = the half the window is in, so Chrome's own "reopen where it
  was" remembers the user's side. Placement works on the VISIBLE frame
  (`DWMWA_EXTENDED_FRAME_BOUNDS`, invisible borders excluded), per-monitor
  DPI aware.
- **Web side, moving DOM into the PiP document:** nodes are moved (listeners
  survive) and put back on `pagehide`. Things that DON'T follow the node:
  `<use href="#i-…">` resolves in its own document (clone the sprite in);
  a `ResizeObserver` only sees its own window's document (create one from
  the PiP window); listeners on `document` (keydown, dropdown outside-click,
  modal Escape) must be bound on the node's `ownerDocument`; stylesheet must
  finish loading before measuring (else `--filterbar-h` is wrong and sticky
  headers overlap rows).
- The page is responsive down to 320px (the PiP is ~480px). There used to be
  `min-width: 700px` on `html, body` for the old Electron window — it forced
  horizontal overflow in the PiP; only Monitor/Office keep a 700px floor.

## Live list (`agent/src/live.js`, `/api/live`)

Separate from `/api/stream` on purpose: the metrics stream re-scans every
transcript (~7s CPU cold, ~200ms per push), the live feed only reads the tiny
registry (~0.1ms). One hub per agent: fs.watch on `~/.claude/sessions` + 5s
poll (catches killed processes, whose files don't change), push only on
change, watch only while a client listens. The Sessions tab stays subscribed;
it patches badges in place and refetches the list once when an unknown
session id goes live.

## Follow the terminal in front (`core/frontWindow.js`, `agent/src/front.js`, `ui/public/front.js`)

Click a claude terminal → the list marks that conversation ("In front",
accent bar) and scrolls to it: no key to read and search for. Task settings ›
Cards › List › **Follow the terminal in front** (on; per window kind, like
the rest of Cards). Verified on 12 real claude processes, one WT window each:
- **The foreground, else the z-order:** "in front" = the window in front
  when it is a claude terminal; else (the list itself, a browser, an editor
  in front) the claude terminal highest in the z-order (EnumWindows,
  skipping minimized and cloaked = other virtual desktop) — still the
  terminal the user was in last, and an answer at start with no history.
  **The z-order alone was one click late** (0.10.2 test build: click A, then
  B → the list showed A): EVENT_SYSTEM_FOREGROUND comes before the clicked
  window is moved up the z-order. So the foreground window comes first, and
  every foreground change is looked at again 300ms later (a thread timer).
- **PID → window** = the switch trick (AttachConsole + GetConsoleWindow +
  GA_ROOTOWNER): 12 of 12 found, 27ms cold / 7ms warm for all 12. Redone only
  when the PIDs change, a mapped window is gone, or a terminal window it does
  not know comes to the front (a tab dragged out, a claude just started).
- **Several claude tabs in one window:** WT's window title IS the selected
  tab's title, which is the console title claude sets (`✳ <name>` idle,
  `◑ <name>` working; 11 of 11 equal). The helper sends **only** the PIDs
  whose console title matches, glyph left out; a tie → the agent takes the
  one prompted last of those. No claude tab matches (another program's tab
  is selected) → the claude tab picked last in that window. Titles are read
  again when none matches (≤ every 400ms, plus one look 450ms later).
  Sending every tab's PID with the match first was a bug: the agent
  re-sorted them by last prompt, so with sessions opened as tabs
  (`terminalTabs`) switching tabs never moved the mark. Verified live:
  three tabs in one window, switched by UIA, one tab renaming itself; the
  mark followed every switch.
- **No polling:** one PowerShell helper (C# compiled once, ~65 MB, ~0 CPU)
  with `SetWinEventHook` on EVENT_SYSTEM_FOREGROUND, plus title changes of
  the process hosting the top window (a tab switch changes the title, not
  the foreground). The working glyph flips now and then (◐/◑, measured):
  only the z-order walk again (~1ms). First answer ~0.3s after start.
  `spawnPowerShell`: the script is stdin's FIRST line, the next lines are
  the PIDs (one line per change); stdin closed → it ends (also when the
  agent dies). Restarted 3s after it ends by itself, given up after 5 ends in
  10 min. Ctrl+C in a terminal while attached must not end it
  (`SetConsoleCtrlHandler`). It writes nothing to any console, sets no
  title, moves no window.
- **Prompt fallback:** `promptedAt` → the conversation prompted last, only
  for a process the window helper can't place (a terminal inside an editor;
  other systems). A prompt can come from a scheduled job too: for a window
  it knows, the window decides.
- **Runs only while a list follows** (a client on `/api/front`): the widget
  while its card is open, the browser tab while visible (or pinned), the
  Sessions view only; 30s grace after the last one leaves. At start nothing
  is sent until the window answers (≤ 3s, then the prompt fallback), so the
  list never scrolls to a guess and then again.
- **Never pulls the list away:** pointer over the list, scrolled / typed in
  the last 5s, a menu / popup / dialog open, or typing in the search box
  (only while that window has the focus: the box keeps the focus inside a
  window the user has left) → no scroll; a pill at the bottom "In front: …
  Show ⌄/⌃" (the arrow says where the row is). Not listed → the pill says
  why: hidden by the search (Clear search) or a filter (Show all). A
  routine's conversation (Tasks layout: no row) marks its chip, or the +N
  it is behind, with a note "in Routines › X" for 6s.
- **A re-render cancels a smooth scroll** (Jira / GitHub data coming in
  while it scrolls: it stayed at the top once). For 2s after a scroll, a
  render that leaves the row out of view scrolls there again.
- Testing: `front` options of `createServer` (`createWatcher`, `supported`)
  fake the helper; drive pages with `offscreen: true` windows — a hidden
  window does not repaint a scroll, its capture shows the old frame.

## Delete = move-to-trash (never rm)

`core/trash.js` moves the `.jsonl` + sibling dir into
`~/.claude/.csm-trash/<ts>-<uuid>/` with a `.csm-meta.json`, fully restorable.
Guards: UUID-shaped id only + `assertInside(projectsDir)` against traversal;
restore refuses to overwrite an existing conversation; `rename` with copy+rm
fallback on `EXDEV`.

Task settings › Trash shows `trashStats` (count, size, how much is older
than 30 days) and "Delete those for good…" → `/api/trash/empty` with a whole
number of days ≥ 1 (emptying everything stays a CLI job: `csm trash`).
Never test it on the real trash: point `CLAUDE_CONFIG_DIR` at a temp dir.

## Agent security (don't weaken)

Binds `127.0.0.1` only; per-run timing-safe token (header or `?token=`); Host
allowlist (anti DNS-rebind); static path-traversal guard. Mutating endpoints
(`/api/open`, `/api/delete`, `/api/restore`) only accept a sessionId present in
the current scan — never an arbitrary path or command. The one exception is
`/api/new`: it takes a folder, which must be an existing directory given as a
full path; the program is always `claude`, the session id is generated
server-side, and the client only adds an optional name (control chars and
quotes stripped, one argv entry, never through a shell) and the
skip-permissions flag. `/api/open` and `/api/new` also take a `placeRect` (desktop
widget): four integers saying where the terminal being opened goes — nothing
else is taken from it. `/api/open` may take a `command` reference
(`{kind: 'rule', id, key}`, key checked against the configured prefixes)
for a task's next step: built from the settings like `/api/new`'s, sent
as the resumed conversation's next message, never free text.
`/api/new` may also get a `taskKey` (must match the key shape) and a
`firstCommand` **reference** (`{kind: todo|routine|rule, id?, key?}`): the
agent builds the command text from the saved settings (`buildFirstCommand`,
`cleanCommand`: `/name args`, no quotes/`;`/`$`) — the client never sends
command text. Task links/confirm/dismiss take a scanned sessionId only.
`/api/plan/never` adds a scanned sessionId only; taking one off (or `all`)
only removes ids already in that list.
The GitHub token of the account in Task settings › Pull requests of
(`gh auth token --user`) lives only in the agent's memory, as GH_TOKEN in
the env of its own `gh api graphql` searches — never on a command line,
in a file, a log, an error or a response.
The Jira token is never sent to the page (`/api/settings` says only
`hasJiraToken`), and `/api/jira/test` sends the **stored** token only to the
**saved** site — testing a site being typed needs the token pasted again.
`/api/queue/start` takes a filter id + a ticket key only: the filter must be
in the settings and the key in **that filter's last Jira result**
(`queueTicket`); the command is built here (`buildFirstCommand` kind
`filter`). `/api/settings/terminal` changes only `terminalColors` /
`terminalTabs`, each validated before anything is written (a bad value
once overwrote it with the default).
`/api/pr/asked` ("Asked again") takes `repo` + `number` of one of the
user's **open PRs in the last list** and writes GitHub's URL for it, never
one from the request; its Undo (`cancel`) only takes the time of a request
already in the log.
`/api/startup` takes nothing from the request: it reads what is due.
`/api/quiet` takes `{on: true|false}` only.
`/api/front` takes nothing either: it says which live conversation is in
front (a session id from the registry).
`/api/settings/check` (Import) only returns `normalizeSettings` of the
file it is given; it writes nothing.
`/api/deploys/refresh` takes nothing either. `/api/env-deploy/start` takes
only ids of workflows of the last `info` answer (staging environment only);
repository and branch in a request are ignored. The guard keeps Auto sessions
away from it like from every csm endpoint. "Merge it again"
(`/api/open` `command` `{kind: 'rule', id: 'remerge', key, branch?}`): the
branch must be one the last deploys check found the task taken out of
(`deploys.remergeBranch`), else the first such one; any other is ignored.
`/api/staging/*`: the workbook opened is the one in the settings file
(`/api/staging/test` opens the one being typed, read-only, and a typed
`link` only if it is a sharing link, through its download). A change names
one of the user's **own rows as last read** + `set: selected | batch |
passed` or `take: due | priority | tester`, with the `tok` of what was
shown; a new row names a repo of one of their tasks and a tester of the
settings. Cell text, branches and row numbers in a request are ignored.
`/api/staging/bulk` is those same two kinds, several at once (≤ 30 tasks
to add, ≤ 100 cells), checked the same way, in one write. `background:
true` only changes when the answer comes (a job id at once);
`/api/staging/jobs` takes nothing and says how csm's own writes went
(what in words, state, outcome: no cells of the sheet).
`/api/staging/signin` / `signout` take nothing: the sign-in window opens
on the SAVED workbook's site (SharePoint only); the app's cookies are only
sent to SharePoint by Chromium itself.
GitHub activity: `/api/activity/read` only marks ids already in the store
(≤ 200); `/api/settings/activity` takes one known kind + a boolean, or a
whole number of minutes 1–30. Other people's comment text is stored and
shown as text only (≤ 300 chars, `textContent`, XML-escaped in toasts);
links are GitHub's own URLs from the search, and a toast button only ever
opens an https://github.com/ URL.
Jira comments: `/api/comments/*` answer 409 unless a Jira site is saved
and Jira comments are on. `people` is GET (`?q=` = a user search on
the **saved** site, ≥ 2 chars); `dismiss` takes a comment id (digits)
the store holds **and someone else wrote**, nothing else; `refresh`
takes nothing (≤ every 15s). Jira is only ever read (GET, `jiraGet`:
the saved origin, `/rest/api/3/` only, no redirects). Comment text
reaches the page as text only (≤ 600 chars, `textContent`); a link is
built here (`commentUrl`: saved site + checked key + digits) and a toast
button opens only `https://<host>/browse/<KEY>[?focusedCommentId=<n>]`
(`isJiraUrl`). Fix / Reply are command **references** (`{kind: 'rule',
id: 'qaFix' | 'qaReply', key}`) built from `settings.comments`.
Team chat: `chatGet` sends only `read` and `thread`, only to the **saved**
https origin, no redirects; its token is read from the chat tool's own file
each time and never reaches the page, a log, an error, an export or a file
of csm's. `/api/chat/test` takes room names only (≤ 5); a settings file or
pack never changes the chat address.
`/api/claude` takes nothing (`?fresh=1` only re-checks): state, version,
plan; never the e-mail or org of `claude auth status`.
Auto: `/api/auto/*` (`edit`, `start`, `restart`, `stop`, `done`, `skip`, `tab`, `log`) take ticket **keys** only (checked against the
project keys), a mode (`auto` | `approve`) and the day switch; `answer` also
takes option numbers or the user's own words, kept as data; the
command is always built from the settings (`stepCommand`: the task /
Fix / PR feedback command + ` --auto [--phase=…]`). claude runs as
`claude --bg --permission-mode auto --settings <csm-auto/auto.json>`
(or `bypassPermissions` when the user turned `auto.bypass` on), spawned without a shell. A tab
only ever runs `claude attach <id8>` of a session csm started. Any local
process can read the token from `/` (index.html), so an Auto session must
not reach this agent at all: its guard denies URLs to the agent's port
(`agentPorts` in guard-config, the running port + 4778).
Setup: `/api/setup/preview` / `apply` take a pack (≤ 8 MB) checked by
`checkPack` (pack names / relative paths only, no `..`, ≤ 2 MB a file);
nothing is written by `preview`; `apply` writes the team's settings
(`mergePack`: never the e-mail, token, GitHub login, sheet name, plan files)
and the skills ticked, moving a different one to `csm-skill-backups`
first. `export` never packs secret-looking files (`looksSecret`).

## Jira tasks (`core/tasks.js` + friends, `agent/src/taskService.js`, `ui/public/tasks.js`)

Conversations are tied to Jira tasks; a "Tasks" layout groups them per task
with its Jira status, PRs and the next step. Verified on real data — keep:
- **The repo is public: nothing company-specific in code.** Site, project
  keys, repos, statuses, routines and commands live only in
  `~/.claude/csm-settings.json` (`normalizeSettings` validates every field;
  defaults are empty / generic). Links, dismissed guesses and task history are
  in `csm-state.json` (`updateState` serializes writes).
- **Key detection** (`detectTask`): link > branch > worktree folder name >
  `/rename` > first command's args (all "sure") > first prompt > AI title
  (guesses, shown with `?` and Confirm / ✕). Only configured prefixes count
  (so UTF-8 / SHA-256 / ISO-8601 never match).
  - **`isMeta` user records are skipped** for the first prompt: after a slash
    command Claude Code injects the skill's whole body as an `isMeta` user
    message, and its example keys (`ABC-123-add-oauth`) were being guessed.
  - **A text naming 3+ distinct keys files under none of them** (a pasted
    list, a daily report): it used to take the first key it mentioned.
  - **3+ task keys across the branch history → `multi`, not filed** (VOC,
    long sessions): otherwise it lands under whichever branch came last.
    Every branch is read in the background (`branchHistory.js`, cached by
    byte offset in `csm-branch-cache.json`) after the list is on screen;
    `/api/sessions` says `branchPending` during that first pass and the page
    asks again 1.5s later, or VOC sessions sit under a task until a reload.
  - Sub-tasks roll up to their parent (Jira `parent`); a session whose first
    command is a routine's goes to the Routines row, not No task.
  - **Routines row:** the first 4 routines in Task settings order as chips,
    the rest in a **+N menu** (open / resume, "Change the order…"); ≤ 600px
    (widget card, pinned window) 3 chips on ONE line — long labels shorten
    (…), ≤ 480px the "Routines" word leaves only its icon. At 440px the old
    4 chips + "+1" took two lines. Both +N buttons are rendered and CSS
    shows the one that fits. Task settings › Routines rows are reordered by
    their grip (drag, or ↑ / ↓ on it); only the grip starts a drag so the
    inputs keep text selection.
- **Jira:** GET only (`/rest/api/3/search/jql`, 50 keys a batch, per-key
  fallback on 400 for keys that don't exist), `redirect: 'manual'`, only the
  saved https origin. Token: DPAPI (CurrentUser + entropy) in
  `~/.claude/csm-jira.dat`, passed to PowerShell on stdin; elsewhere
  `CSM_JIRA_TOKEN`/`CSM_JIRA_EMAIL`. Refreshed every N minutes and when a
  task's session goes busy → idle (`/api/tasks?refresh=KEY`).
- **PRs:** `gh api graphql` searches (`author:@me` in the configured repos):
  every open PR (with `reviewDecision` + review threads) in one search, then
  the closed / merged ones of the last 60 days per repo, side by side,
  `sort:updated-desc`, page after page (≤ 1,000 a search). One search of
  100 used to be all: GitHub's "best match" order dropped 556 of 657 PRs at
  random, so tasks showed no PR and a false "no PR to master yet". Closed
  ones skip `reviewDecision` (computed per PR: 2.4s → 1.4s a page); 657 PRs
  take ~6s. A failed page fails the fetch (the last list is kept — a partial
  one invents steps). A PR maps to a task by the key in its head branch,
  else its title. A task with NO PR of its own borrows the PRs of a worktree
  its conversations worked in (a follow-up done on another task's branch),
  marked `via` and shown as "via <branch>". A long task can have dozens:
  the group shows open PRs + the newest closed one per repo/base, the rest
  as "+N older".
- **Reviews of open PRs (`reviewInfo`, github.js):** the open search also
  brings the author, labels, how many reviews are requested, the last 50
  reviews and Conversation comments, and REVIEW_DISMISSED events (15 real
  open PRs: ~3.2s). `reviewDecision` + unresolved threads missed a
  "needs-attention" review whose findings were only in its **summary**: 0
  threads, unanswered for 3 days. Now **to answer** = unresolved threads +
  COMMENTED / CHANGES_REQUESTED reviews with a body, newer than the
  author's own last review / comment; bots, PENDING reviews and an
  approval's note don't count. **Conversation comments are not "to
  answer"**: nothing to resolve, GitHub never holds a merge on one. A review
  job's "nothing to fix" note on a draft (posted from a person's account,
  so not filtered as a bot) showed as "1 to answer" with a feedback step;
  in 100 real PRs (2 months) the only other Conversation comment by someone
  else asked for nothing. They still count as the user answering (their
  own) and as someone speaking (`lastOtherAt`, Ask again). The review job's
  "needs-attention" comes as a COMMENTED review, 2 of 6 with no thread at
  all, so those stay. **Approval dismissed** = a reviewer's
  latest decision is DISMISSED and the event says it was APPROVED (a
  force-push does that); ignored while `reviewDecision` is still APPROVED.
  A draft keeps its approvals: "Draft · Approved".
  **"Approved (N)"** = how many people's approvals GitHub still counts.
  An approval given **before the last push** (newest force push, else the
  head commit's time — GitHub has no time for a plain push) still counts
  and is noted in the PR details (`approvedBefore`). Verified: with the
  repo rule "dismiss stale approvals on push" ON, a rebase that left the
  PR's diff identical kept a 5-day-old approval; a push that changes the
  diff gets it dismissed (→ "Approval dismissed"). A repo without that rule
  keeps them whatever changed — that is what the note is for.
- **Review requests (`core/reviewLog.js`):** csm can't see the chat post
  that asks for a review, and a PR asked for several times got its first
  review on day 5. `~/.claude/csm-review-log.jsonl`, one line per PR per
  request, `{"pr":<GitHub PR URL>,"at":<ISO>,"to":<≤60 chars>}`, written by
  the user's own post command after it sends, and by **Asked again** in the
  PR details; Undo appends `{"pr","cancel":<at>}` — the file is append-only
  (other tools write to it too). Read with an mtime cache, last 1 MB.
  Steps from it (all run the `prPost` command, `RULE_ALIASES`):
  `askReview` (ready status, PR to master out of draft, no request and no
  review yet), `askAgain` (asked, nobody reviewed / commented since, for
  `reviewRemindDays` working days Mon–Fri, local; default 2, 0 = off) and
  `reapprove` (approval dismissed after the last request). The last two are
  kind `remind` (amber, bell) and count in the Tasks number like actions.
  `skipPrLabels` (e.g. data-fix PRs with no review round): none of these.
- **PR-only groups:** an open PR whose key has no conversation here gets a
  group (`orphan`) only when its step is feedback / reapprove / askReview /
  askAgain and it has no skipped label, only in the unfiltered list. Its
  step runs in a conversation whose branch / cwd history names the key
  (none → text only). A finished task stays up (not folded) while its open
  PR has comments to answer.
- **PRs after a PR command:** when a task's conversation goes busy → idle
  (`?refresh=KEY`), the open PRs alone are read again (≤ every 20s); one no
  longer open (merged / closed) → everything. Was: up to `refreshMinutes`.
- **GitHub has its own interval, `prMinutes`** (Task settings › GitHub, 5–60,
  default 10); `refreshMinutes` is Jira's (+ the team chat). They were one:
  at 2 minutes, wanted for Jira, the PRs alone cost ~6,450 points an hour of
  GitHub's 5,000. A full read was 215 points, 208 of them the open search at
  `first: 100`; `readPrs` asks for the open PRs last seen + 10 (29 → 60
  points) and for all when that many came back. `gh api rate_limit` lags
  behind: ask a query for its own `rateLimit { cost }`.
- **PR details:** opened from the progress popup's PR phase (the PR chips
  are gone: see "Where a task is") → a popup (the menu pattern +
  `fitMenu`): per open PR its state, approvers (those from before the last
  push on a muted line), dismissals, **every comment**, requests made +
  **Asked again**; merged / closed folded. Built with DOM nodes only:
  comment text comes from other people.
  - **Comments (`discussion`, `reviewInfo` → `discussionOf`)**: the list
    hides the red card when nothing blocks the merge, but the popup shows
    them all. **Blocking** (red, all shown) = an unresolved thread or a
    review with a summary not answered: the same as "to answer". **Other
    comments** (newest 3, then +N more) are tagged **Answered**,
    **Resolved** or **No answer needed** (a Conversation comment, an
    approval's note). Bots are left out, except a bot's unresolved thread
    (it still holds the merge). ≤ 30 of those; blocking ones never cut.
  - **Threads sit inside the review they came with** (first comment's
    `pullRequestReview`), with file:line (an outdated thread keeps
    `originalLine`). A review with no summary adds nothing, so its threads
    stand alone.
  - **↳ reply link:** a thread → its last comment (`comments(last: 1)`) +
    resolved by; a review / comment → the user's first comment or review
    after it. GitHub records no "reply to" for those.
  - The open search brings each thread's first and last comment: 9 real
    open PRs read in 1.7s warm (3.9s cold).
  - **Several open PRs fold** (a task in several repos, each with its
    comments: one expanded PR filled the whole popup and hid the others).
    With 2+ open PRs every PR folds to its top line + a summary
    (`ppSummary`: approvals, "N to answer" in red, comments, asked N×);
    the top line toggles (its links still open GitHub), the head says
    "N open PRs · M repos" with **Expand all / Collapse all**. At first a PR
    that needs the user (to answer, changes requested, approval dismissed)
    is open, the rest folded; what the user folds / unfolds is kept per PR
    URL (`ppFolded`) until the page reloads. One open PR: as before.
  - **Its frame is fixed while open (`fixPopFrame`).** It used to follow
    its content: every fold resized it and `fitMenu` placed it again
    (opened above the chip it grew upward, and could flip below it) — the
    popup jumped. Now its height is set once, at what it needs with every
    PR unfolded, capped by its max-height and by the room beside the chip
    (the widget card cut a taller one off, with no way to scroll to its
    bottom); folding, "+N more" and the merged list only change what
    scrolls inside. The head and each PR's top line are sticky, so a long
    PR folds from anywhere in its comments, and the line clicked stays
    under the pointer (`scrollTop` corrected). Measured: 0px frame and
    line movement, opened above and below the chip.
- **In master (`inMaster`, nextStep.js):** a conversation whose work
  is in master gets an outlined `in master` badge (outlined: the Jira
  status "Merged" is a filled pill and often means merged into develop),
  in every layout. Rule: the task's PRs to `masterBranch` (closed unmerged
  ones left out) **of the repo the conversation worked in** — a segment of
  its cwd named after the repo, or `<repo>-…` (a worktree beside the
  checkout) — all merged; its repo has none → every PR to master of the
  task, ≥ 1. So a task in two repos, api PR merged and web PR still open:
  its api conversation is in master, its web one is not.
  Only **sure** keys (a guessed key may be the wrong task, and this list is
  offered for the trash). `/api/tasks` sends `inMaster` (session id →
  the newest of those PRs) and per task `inMaster` (all of its PRs to
  master merged → badge on the group head; the folded finished tasks say
  "N in master"). Filters › **In master** (count, pinnable; hidden until
  GitHub repos are set) shows them all, finished tasks unfolded, with a
  strip whose **Select all N** turns Multi-select on with those rows
  ticked — the selection bar's Move to trash does the rest. csm never
  moves them by itself. Real data: 5 of 42 conversations got it (all sure
  keys); Jira still said Ready for Prod on one of them (Jira lags the
  merge), which is why the badge reads GitHub, not the Jira status.
- **Whose PRs (`settings.githubLogin`):** `author:@me` = gh's ACTIVE
  account, so switching gh to another account (to push to a personal repo)
  gave 0 PRs and every task said "no PR to master yet" until switched back
  (verified: 670 PRs as the work account, 0 as the other). With a login,
  every search runs with `GH_TOKEN` = `gh auth token --hostname github.com
  --user <login>`; the active account is never changed. '' = the active
  account (as before). gh has no sign-in for it → `signedOut`, no search,
  the last list is kept and the header label says `PRs from HH:MM`
  (`github.okAt`). The select lists `gh auth status --json hosts` (no
  tokens without --show-token; old gh without --json → just the active
  account). `gh auth login` has no `-u`: say "sign in as X".
- **Branch on a row** of a conversation filed under a task: `taskBranch`
  (`tasks.js taskBranchOf`) when the branch it ended on doesn't name the
  task — 23 of 27 real ones ended on develop / master / HEAD. From the branch
  history (the one its `-develop` / `-staging` copies extend), else a
  worktree folder (the segment after a `worktree(s)` folder — a
  `verify\ELS-1-shots` folder is not one). Shown as `<task branch> · now
  develop`; a last branch not naming the task is greyed, `HEAD` reads
  "detached HEAD".
- **Next step runs in the conversation that did the task's work**
  (`runIn`), not in a new session: a new one in the main checkout had to
  guess the branch and opened a PR from develop (the user runs these
  commands in the working session, worktree-based). Ranked: worked on a
  branch / worktree of the task > worked in any worktree > running > in the
  PR's repo > newest. Not running → `/api/open` with a `command` reference
  resumes it as `claude --resume <id> "/cmd KEY"` (verified: the command is
  sent as its next message). Running → switched to, and the page copies the
  command first (the clipboard refuses a page that lost the focus) for the
  user to paste: nothing types into a live terminal.
- **First command of a new session** = claude's last positional argv entry
  (`claude --session-id <id> … "/cmd args"`), only for new sessions and only
  when it starts with `/`.
- Without Jira the task head falls back to a PR title, then a session title,
  minus the key (a session renamed to just the key says nothing).
- **Jira status filter** (Filters popover, pinnable like the others): applied
  on the page in `render()` like Running, because statuses come from
  `/api/tasks` after the list. Options = the statuses of the listed
  conversations' tasks (rolled up; guessed keys count, as the Tasks layout
  files them) in workflow order with counts, then No task. Hidden in the bar
  and the popover while Jira is not set up (`.fb-na`).
- **Due date** (`ui/public/due.js`, Cards › Due date, Filters › Due date):
  the task search asks Jira for `duedate` (`issue.due`, YYYY-MM-DD only).
  Each task in `/api/tasks` has `due` = `{date, key}`: its own date, else
  the earliest of its **unfinished** sub-tasks' (`taskDue`; a Done
  sub-task sets nothing). The card head shows it after the status, worded
  like the From Jira rows (`q-due`, calendar-clock icon): red "overdue N
  days", amber "due today", else "due tomorrow" / "due Wed" / "due
  Jan 5"; the tooltip has the full date and the sub-task it came from.
  **Overdue counts until the task is finished** (`finishedStatuses`),
  whatever its phase: the user chose this over "only while it is To Do /
  In Progress", so IN REVIEW / Ready for Prod past their date are red
  too. A finished task shows no date. Counted against the page's clock
  (local days), so it turns at midnight without asking the agent. The
  **Due filter** (pinnable; hidden while Jira is not set up): Overdue /
  Due today / Next 7 days (1–7) / Later / No due date, every one offered
  with how many conversations (an empty one too); finished tasks and
  conversations with no task are in none. Real data on 2026-12-28: 33 of
  35 tasks had a due date, 4 conversations overdue.

## From Jira (`core/queue.js`, `/api/queue/*`, top of the Tasks layout)

Tickets of the user's **saved Jira filters** (Task settings › Start from Jira
filters: id, command, run `new` | `resume` + session name) that have no
conversation yet, each with a button that starts one. Verified on real data:
- **Read:** `GET search/jql?jql=filter = <id>` (+ `nextPageToken` paging,
  ≤ 300) and `GET filter/<id>` for its name, all filters in parallel, on
  the Jira refresh interval or the block's sync button (`/api/tasks?queue=1`).
  A failing filter keeps its last tickets and shows the error.
- **"Has a session"** (`queueSessionKeys`) = the key a conversation is filed
  under (and the task it rolls up into) **plus every key in its branch / cwd
  history** — a VOC session works on many tickets' branches and is filed
  under none. Also `taskHistory` (conversations Claude Code deleted). Started
  from the queue (`queueStarted` in csm-state) counts before any transcript.
- **Not listed** (shown folded with why): has sessions, **done in another
  conversation** (Today's plan mark, `doneIn`, only while that
  conversation is in the scan; its ▾ has "Not done in … · list it again"),
  started, hidden until tomorrow (`queueHidden`), or a project in
  `skipProjects` (another team's request whose work is done in a ticket of
  yours). A ticket marked done in a conversation that names it nowhere (on
  develop, other keys typed) stayed offered with Start: the queue never
  read the plan's mark.
- **Order:** due date, then priority, then filter order (a ticket in two
  filters uses the upper one's command — the settings rows are draggable).
- **Resume** filters go to the newest conversation `/rename`d to the
  session name (`titleSource: customName`) whose folder exists, resumed as
  `claude --resume <id> "/cmd KEY"`; open → switched to, command copied
  (same as a task's next step). **New** → the folder where the command was
  last started (main checkout, not a worktree), else the newest task
  conversation's; none → 409 `needNew` → New session dialog preset.
- **"Jira filters" multi-check** (bar + Filters popover): which filters'
  conversations to show, + "Other conversations". Members = the filters'
  tickets and their parents. **Not saved: all on at every start.**
- **The page's 15s auto-refresh re-rendered the list and closed any open
  menu** (ticket ▾, task chip, routine ▾) — it now skips while
  `tasks.menuOpen()`.

## Today's plan (`core/plan.js`, `agent/src/planService.js`, `ui/public/plan.js`)

The tickets the user listed for the day (a morning post written as a
Markdown file), checked against the conversations: which have none, which
are open, which were worked on today. **Read only** — csm never writes or
posts the list. Verified on a real 20-ticket list:
- **Source:** Task settings › Today's plan › files (`plan.files`, ≤ 5,
  full `.md` / `.txt` paths only, `{date}` = local YYYY-MM-DD, `~` =
  home, ≤ 256 KB). The **first file that exists** today is read (e.g. the
  posted copy before the draft). None → the popup offers **Paste today's
  list** (csm-state `planDay.paste`, kept until midnight).
- **Parser** (`parsePlan`): a list line (`N.` / `N)` / `NN/` / `-` `*` `+` `•`;
  a real list of 12 tickets written `01/ KEY` read as 0 before `/` counted)
  that **starts** with a configured task key is a ticket; a bulleted one
  after a numbered one is its sub-ticket. The list ends at the first
  non-list line ending in `:` (`Off my list:`); keys after it are
  `after`, keys further in a line are `mentions` — neither counts (the
  footer names them). `: NN%` → pct, text after `Today:` → shown under
  the ticket, a leading `(…)` is dropped from the summary.
- **State** (`planStates`): `live` (waiting > busy > idle) › `today`
  (a conversation of the ticket active since local midnight) › `old` ›
  `none`. A ticket's conversations = filed under it or rolled up into it,
  **or any key in its branch / cwd history** (same `sessionKeys` as the
  queue), plus its sub-tickets' (per the list, not Jira), plus the one
  marked **Done in another conversation**. "Not started" = `none` + `old`.
- **Marks:** **Nothing for me today** (parked: not counted) is for today
  only (`planDay` in csm-state, reset by date). **Done in another
  conversation** (a scanned session id, picked from today's / live ones;
  `/api/plan/done-in` takes `keys`, all of them in today's list, ≤ 100) is
  **kept across days** in csm-state `doneIn` (key → `{id, at}`, ≤ 500,
  `doneInMarks` / `capDoneIn`): the work was done there, and From Jira
  reads it too. Up to 0.9.1 it sat in `planDay` and went at midnight —
  the next day's plan and the queue offered the ticket again; those marks
  are still read and moved on the next write. A mark counts as **worked
  today** only on the day it was made; later the conversation is just one
  of the ticket's (today / old by its own activity). Undo (`id: null`)
  also takes a key off today's list if it is marked (From Jira).
- **Suggestion: keys the user TYPED** (`planSuggestions`). A day's real
  list had 11 tickets done in one conversation on master (no branch names
  them), marked by hand one by one. `branchHistory.js` (cache v3) also
  keeps, per transcript, the keys typed in prompts: `{KEY: {n, at}}`. Only
  what the user wrote counts — not tool results, Claude's text, `isMeta`
  skill bodies, or **compaction summaries** (`isCompactSummary`: user
  records that repeat every key seen; they inflated the counts 4–11× before
  being skipped); a slash command counts by its `<command-args>`. A
  pasted list DOES count ("check these QA bugs" + 18 keys was the work;
  in 30 days of real prompts 492 named 1–3 keys and the 6 with 13–28 keys
  were all instructions with a list), so only > 40 keys (a board dump) is
  dropped. The background read covers conversations active today / live
  too; typed keys alone never trigger a rescan. Today's / live
  conversations with typed keys of tickets not started today → the popup
  shows the top one (2+ keys) with **Count all N** / **Choose…** / ✕
  (`planDay.dismissed`, `/api/plan/dismiss`, scanned id). Never counted
  unasked: a status check names keys too. The **Done in…** picker lists
  conversations that typed the key first, then a checklist: the ticket +
  its open sub-tickets of the list (ticked, one line, Show) + other open
  keys typed there (unticked, Tick all) → **Count N tickets**. On the real
  day the top suggestion held exactly the 11 hand-marked tickets.
- **Not suggested at all:** conversations started with a **routine**, and
  the ones closed with ✕ › **Never suggest this conversation**
  (csm-state `planNever`, kept across days, ≤ 100; toast Undo; Task
  settings › Today's plan lists them with **Suggest them again**,
  `/api/plan/never`). A replay of 4 real days found the user's daily
  report conversation (one long conversation reused every morning, where
  the day's keys are typed to report them) eligible every day and on top
  of the popup on one; ✕ › Hide until tomorrow alone brought it back each
  morning. They still appear in the Done-in picker, as plain "other
  conversations active today".
- **Start** = the task command (`taskCommand`, `buildFirstCommand` kind
  `todo`) in a new session named `KEY summary`, in the folder the command
  was last started in (`startFolder`); none → 409 `needNew` → the New
  session dialog, preset. `/api/plan/start` takes only a key that is in
  today's list; the command is built by the agent.
- Jira: the list's keys are added to the batch `/api/tasks` already asks
  for (`extraKeys`, ≤ 100), so the popup has status, type and priority.
- **UI:** Today button (count = not started; hidden until set up or a list
  was pasted, or by `plan.showButton`), the popup (container query
  `@container plan (max-width: 640px)` for the 440–480px windows: state
  badge on line 2, sub-tickets folded past 3), and the **Today's plan**
  filter (client-side like Running: a strip names the tickets with no
  conversation; in the Tasks layout the groups follow the list's order
  with a `Today #n` tag).
- **Header ≤ 600px** (browser only, not PiP / widget): `.actions` →
  `display: contents` + `order`: search + New session, then Today, the
  switches and the tools (101px, was 123px with the Today button added).
  ≤ 400px: Today and New session show only their icon.
- **Widget:** menu item **Today's plan (N not started)…** (`/api/plan?summary=1`)
  → panel + `widget:plan`. **Remind me at HH:MM** (`plan.remind`): checked
  every minute, one notification a day when tickets still have no
  conversation; click → the popup.
- **Testing the widget menu:** stub `Menu.buildFromTemplate` only for the
  button's template. Replacing it outright breaks Electron's start-up
  default menu ("Invalid menu" error dialog on screen). Stub
  `Notification.prototype.show` so no real toast appears.

## GitHub activity (`core/ghActivity.js`, `agent/src/activityService.js`, `ui/public/activity.js`)

What other people did on the user's PRs, and on the PRs they reviewed: a
bell in the header (count = unread), its popup (All / My PRs / PRs I
reviewed), a blue dot on the progress bar's PR phase with something unread, and Windows
notifications from the desktop app. Kinds (`ACTIVITY_KINDS`): comment,
approve (+ dismissed), merge (into `masterBranch` → notification; other
bases only listed), resolve (a thread of mine on a PR I reviewed, or a
thread on my PR), reply (to my comment on a PR I reviewed), reviewedMerge
(off for notifications by default: most of them are). Per kind
**Windows** / **In the list** in Task settings (`settings.activity`, also
the widget's Notify me submenu). Always left out: bots, the user's own
actions, PRs with a `skipPrLabels` label. Verified on real data:
- **Rate limit (measured, `rateLimit(dryRun: true)`, 5,000 points/hour
  shared with every other gh tool):** the open search at `first: 100` costs
  208 points, at 27 → 56; reviewed PRs at 30 → 31; the probe 5. Re-reading
  everything every 2 minutes would have eaten the budget, so:
  - **Demand-driven:** a check runs only when `GET /api/activity` is asked
    (the page every 60s while visible, the widget every 60s) and the last try
    is older than `activity.every` minutes (default 2). Nobody asks → no gh.
  - **Probe first** (`probeActivity`, one query): per open PR a fingerprint
    `state|draft|head|decision|reviews|comments|threads|resolved` (a thread
    reply is a review of its own, so it moves the count), my reviewed open
    PRs the same, and the reviewed ones merged in 3 days. Only a changed part
    is read again: my open PRs (`first` = count + 10; one that left the open
    set → the full list, `taskService.prsForActivity`), reviewed PRs
    (`fetchReviewedPrs`, open + merged ≤ 3 days, with threads). A part
    that failed keeps its old fingerprint, so it is read next time.
  - PR `updatedAt` is NOT bumped by every activity (seen going backwards
    relative to comments) — the probe uses counts, not `updated:>=`.
- **Diff, not timestamps** (`diffActivity`, pure): GitHub records no time
  for "resolved", so each check keeps a snapshot (per PR: fact ids seen,
  threads resolved 0/1) and announces what is new. **The first check only
  takes the snapshot** (nothing from before is announced); a PR not seen
  before announces only facts newer than the last check; resolutions are
  announced when a thread was 0 before (or unknown and active since). A
  merged PR without labels in the data keeps its skip mark. Snapshot
  entries live 14 days after the PR leaves the data. Replay on real data:
  first check 0 events, same data again 0, the last 14 days 56 grouped,
  none by the user or a bot.
- **Store:** `~/.claude/csm-github-activity.json` (`{me, at, seq, fp,
  snap, events}`, tmp + rename), events ≤ 14 days / 200, numbered (`seq`).
  Another gh account (`me` changed) starts over. Events are grouped per
  kind + PR + person ("lena reviewed #12 · 2 comments with it").
- **Popup actions:** a comment on my PR → the task's feedback step
  (`tasks.feedbackStep`, same as the step button); merged into master →
  Filters › In master; a resolve on a PR I reviewed → **Changes since your
  review** (`/files/<my last review commit>..<head>`, only when they
  differ); else On GitHub. Opening an item marks it read.
- **Widget notifications** (`ghTick`, every 60s): events with
  `seq > widget.json ghSeq`, notify on and unread; the first run (or an
  agent store that started over) only records the seq. > 3 at once → one
  notification ("1 review to answer, 2 approvals…"). On Windows each is a
  `toastXml` toast with a **protocol button** (Open on GitHub / Changes
  since your review — Windows opens the URL itself; verified accepted, shown
  in 14ms); a click on the body opens the list at that event
  (`widget:activity`). The summary also carries kinds switched off in the
  list but on for Windows (`listed: false`). On the button: a bell + the
  unread count in its badge (state `gh`, 9+ above 9); menu **GitHub
  activity (N new)…** and **Notify me** › session waits + the 6 kinds +
  Notification settings….

## Jira comments (`core/jiraComments.js`, `core/claudeRead.js`, `agent/src/commentService.js`, `ui/public/comments.js`)

csm could not tell that QA had failed a ticket, or that someone had asked
the user something and was waiting: both live only in the ticket's
comments. Now the comments of the user's unfinished tasks' tickets are
read; QA's results go into the progress bar (a red STG / DEV / PROD step,
the rounds), and failures and questions become the card's line, a mark on
the row of the conversation that did the work, events in the bell and
Windows toasts. Verified on 3 real tickets (comments of 0.3–4k chars):
- **Read:** `GET /rest/api/3/issue/<key>/comment?orderBy=-created`
  (newest 50), ADF → text (`adfText`: mentions as `@Name` + their
  account ids, tables as `a | b`, media `[image]`), bots (app accounts)
  left out, ≤ 4,000 chars each. **Only for a ticket whose Jira `updated`
  changed** since its comments were read (the issue search now asks for
  `updated` + `reporter`), ≤ 40 tickets, 4 at a time; a ticket with no
  `updated` (a parent seen through its sub-task) on the Jira refresh
  interval. **When** (Task settings › Jira comments › Check for new
  comments, `comments.every`): 0 (default) = whenever the tasks' issues
  are read again (`refreshMinutes`; a pass ≥ 30s after the last); or
  every 1–60 minutes on its own clock — one `search/jql` with
  `fields=updated` per 50 tickets (`fetchUpdated`), then only the
  changed tickets' comments (the task data's `updated` if that search
  fails). Not sooner, whatever the task data says. Claude reads each
  comment once, so the interval costs no Claude.
  `/rest/api/3/myself` once: the user's comments answer the
  others. Store `~/.claude/csm-jira-comments.json` (tickets, readings,
  closed questions, people seen; text older than 14 days cut to 300).
  Comments are read for the task's key (the rolled-up parent), not its
  sub-tasks.
- **Claude reads each comment once** (Task settings, on by default):
  `claude -p --model haiku --tools "" --strict-mcp-config
  --no-session-persistence --output-format json --json-schema …`
  (`launchEnv()`, `windowsHide`), the comment on **stdin** as data, never
  on the command line; the answer must match the schema and each value
  is checked (`parseRead`). Gives `result` (failed / blocked /
  incomplete / passed / none), `ask` (me / other / none), `retest`, `env`
  and one line. Measured on 4 real QA comments: 4.3–5.3s, ~$0.01 each, all
  four right — two failures, a pass with a question "not blocking", a
  request that reports no result. Other people's comments of the last 14
  days first, then the user's own after a failure still open (does it ask
  for a re-test?) — in the same pass. ≤ 25 a pass, the rest next time; a
  failed reading is tried again after 1h. One-line summaries are marked
  with a sparkle everywhere.
- **Without Claude** (off, not installed, failed): `readByRules` — never
  a verdict (a wrong red is worse than none). A QA comment is "QA
  replied", a mention "mentions you"; the user's own comment asks for a
  re-test only when it says so ("ready for your re-test", "please verify
  again").
- **People** (Task settings › Notify › Jira comments): everyone seen on
  the tickets (comment authors, Reporter), most seen first, a role each:
  QA / Planner / Decides / Requester / Dev. **QA**'s results are test
  rounds and get Fix / Reply (`comments.fix` / `reply`, run in the
  conversation that did the work like every next step). Anyone else who
  asks shows with their role and only **Open in Jira**: a planner's or
  requester's question is answered by the user, not a command. Nobody
  marked QA yet → anyone's results count. A ticket's Reporter is
  Requester on it unless set. Add someone = a user search on the site.
- **Questions:** an ask with no answer = no comment of the user's after
  it, not closed with **No answer needed** (`dismiss`, undo in the same
  place), ≤ 14 days old. Due = `replyHours` (default 4) **working**
  hours, Mon–Fri 09:00–18:00 local (`workingDue`): amber an hour before,
  red after. A failure that also asks something gets only its Fix.
- **Progress:** rounds per phase by the comment's environment (none
  named → where QA tests now: STG during PR). Failed → that phase's QA
  step red, item `qaFix` (prio 0: first of all); the user asked for a
  re-test after it → QA testing round N+1; passed → ticked. **Being
  fixed** (`qaFixing`, blue info line, spinner mark): the conversation
  that did the work is busy and was prompted after the failure.
  Questions: items `qaReply` / `jiraAsk` (prio 1, ≤ 3, due first), kind
  `bad` once late. The popup has a **Jira comments** line under its head
  (not at the bottom: it read as part of PROD) that opens the comments
  view in its place — To answer / Answered / Being read / Nothing to
  answer — and the QA rounds inside their phase.
- **Events** (`activity.add`, ids `jira:<commentId>`): `qaFail`,
  `jiraAsk` (toast on), `qaPass`, `jiraMention` (list only, `QUIET_KINDS`).
  The first pass only takes a snapshot. The bell gets a **Jira** tab;
  the widget's Notify me has a Jira comments heading.
- Tests fake Jira and Claude (`commentDeps`: fetchComments, fetchMyself,
  searchUsers, readComment, claudeAvailable): nothing leaves the machine.

## Staging sheet (`core/stagingSheet.js`, `core/excel.js`, `core/xlsx.js`, `desktop/src/msSession.js`, `agent/src/stagingService.js`, `ui/public/staging.js`)

An Excel workbook a team shares on OneDrive / SharePoint, where branches
queue for a staging deploy: one row per repo of a ticket. csm shows each
task's rows (in the progress popup's STG phase), says what to do next, and changes the user's
own rows after they confirm. Off until Task settings › Staging has a workbook
and a name. **Its address, its sheet name and people's names are never in the
repo.** Verified on a real shared workbook (~350 rows, many editors):
- **Through a hidden Excel of its own** (`New-Object -ComObject
  Excel.Application`: always a new process, the user's Excel window is never
  touched). It is signed in already, so no app registration (needs an
  admin's consent in most companies) and no password. A read takes 1.5–3s
  (~6s with Jira's dates on the real one), a write + the read that checks it
  ~4s on a local file; ~200–260 MB that go away within a
  minute of Quit. Windows + Excel only.
  - `Workbooks.Open` needs the **file's own address** (spaces as %20). A
    sharing link (`https://….sharepoint.com/:x:/g/…`), with any query,
    opens without an error but as the sign-in **web page** (one empty cell,
    `FileFormat` 44 → code `link`); with `?download=1` it is the real
    table, but a downloaded copy: saving it never reaches the shared file.
    `writeSheet` refuses both. So `resolveShareLink` (workbookLink.js)
    looks the address up in `%APPDATA%\Microsoft\Office\Recent\*.url`
    (written when a file is opened in the desktop app), same host + same
    owner / site, and takes it only when its rows equal the link's
    download. Test puts it in the box; a saved link is replaced in the
    settings at the first read. ~9s, once.
  - **PowerShell does not always exit after COM** (2 of 12 reads hung after
    Quit, the answer long printed; a refresh took 60s): the script ends with
    an `END` line and `runPowerShell({ endLine })` resolves on it.
  - `Value2` is set with `InvokeMember` (the COM binder caches the first
    type: a number after a string threw).
  - A reader that did not reach `END` is killed, by the PID it printed
    (it opened read-only: nothing to lose). A writer never: it may be saving.
  - **Hidden, Excel still puts dialogs on the screen.** A shared workbook
    with changes Excel could not upload (its own, or left by another Excel
    on this computer: the Office cache is shared and offers them again at
    every open) makes Close show **"Performing cleanup — Excel is uploading
    your most recent changes"** (one button, Cancel) and wait on it for
    good. 0.10.3 had its answer, ended the PowerShell at the time-out and
    left that Excel + its dialog on the user's screen; every read after
    that (15 min) left one more. Now a thread (`CsmXl.Watch`) watches the
    process's visible non-XLMAIN windows while it closes and quits, and
    sends WM_CLOSE (= Cancel; Office keeps the changes for the next open)
    once one has been up `waitMs`: 8s for a read (an upload left from
    before may finish meanwhile → `cleared`), 60s for a write. Verified on
    the real workbook: the read came back (12.5s), the dialog was closed,
    that Excel quit by itself ~1.5 min later. The `C` line says how it
    closed; a dialog csm had to close = **`pending`**.
  - **`pending` stops every write** (plan, Add, write: 409) until a read
    closes the workbook cleanly: writing on top of a copy the team does not
    have makes two versions of a row. The STG popup says so and hides the
    write buttons. A write whose upload dialog had to be closed returns
    `uploaded: false` ("saved on this computer only") and sets it too.
  - **Readers left behind** (PowerShell ended, app quit) are listed in
    `csm-excel.json` (`pid` + creation FILETIME as a string, > 2^53) and the
    next read ends those older than 3 min (`STUCK_MS`) — same PID **and**
    start time, and never one whose XLMAIN window is visible (a file the
    user opened can land in it). Writers are never listed. A faked run
    (tests) lists nothing and kills nothing.
- **Reads skip Excel once the user signs in to SharePoint in the desktop
  app** (`desktop/src/msSession.js`, `core/xlsx.js`). A hidden Excel read
  takes 3–6s; the real shared workbook (418 rows) downloads in 0.16–0.7s
  and Node unzips + parses it in 11ms, **every cell equal to Excel's read of
  the same file** (Value2: dates as serial numbers, a formula its cached
  value, errors '', booleans "True"/"False"; a cell's CRLF read as LF, as an
  XML parser does — one note was a character longer before that).
  - **No Graph, no app registration:** a normal window of the app
    (`persist:csm-microsoft` session partition, sandboxed) opens the site;
    the user signs in with Microsoft's own pages (their MFA, their company's
    sign-in); SharePoint keeps them signed in with its cookies, which stay in
    that partition (Chromium encrypts them with the Windows login) and never
    reach the page, an answer or a log. The window closes itself as soon as
    a download works. Verified on the real tenant (device only
    workplace-joined, no PRT): signed in, then downloaded with no prompt.
  - **Download** = `session.fetch` of `<address>?download=1`, else
    `_layouts/15/download.aspx?SourceUrl=` (`msUrls.js`); only
    `https://<x>.sharepoint.com/`. A page instead of a zip that landed off
    SharePoint, on `/_forms/`, or a 401 / 403 = not signed in (`signin`).
  - **The OneDrive app's synced copy was tried first and dropped:** the
    workbook was shared in a Teams chat (it sits in the owner's "… Chat
    Files" folder), and "Add shortcut to My files" takes folders only —
    nothing to sync. The user also did not want OneDrive.
  - **Reads:** downloaded whenever this agent has `download` (the desktop
    app) and the address is SharePoint; again when the page asks and the
    last read is > 1 min old (`WEB_EVERY_MS`); Jira's dates still every
    `every` minutes. **Through Excel instead** while not signed in, when the
    download fails (`web.state`: `signin` | `error`, the page shows
    **Sign in** in the STG popup head / the error in its tooltip), and while
    `pending` (only closing the workbook in Excel tells whether its upload
    went: Refresh or every `every` minutes; a download never clears it).
    The browser-only agent (`npm run web`) has no sign-in: Excel as before.
  - **Never written this way**: a whole-file upload would go over other
    people's changes; Excel merges (co-authoring). Writes stay on Excel.
- **Writes are checked on the shared file:** downloaded every 2s, up to
  30s, while Excel's upload lands (`on: 'web'`, no Excel). Not there in time
  → `late`, this computer's Excel copy only (the link would be the same
  file again). Not signed in → through `staging.link` (a sharing link of
  the same workbook), Excel opening its `?download=1` twice 4s apart
  (`on: 'link'`); and this computer's Excel copy, which alone can't tell —
  Excel's cache holds a write whether it reached the shared file or not
  (`verified: 'shared' | 'local' | false`, `on: 'excel'`). A write Excel
  could not upload (`uploaded: false`) is never checked on the shared file.
  The link is kept when a sharing link given as the workbook is resolved;
  Test checks a typed one leads to the same rows (`linkOk`) and, in the
  desktop app, whether the download holds the same (`web.state`).
- **A write the shared file never showed is held** (`late` and in this
  computer's Excel copy → `pending`, `mine`, `expect` = what was written).
  Seen on the real workbook with v0.10.4: an Add landed in Excel's cache
  only. Excel claimed a clean close (no dialog at the write), but every later
  open met "Performing cleanup" and the row was not on SharePoint. csm,
  reading downloads, offered the same Add again, and Excel refused it
  ("has a row for this branch"). Note that **a pending upload only moves
  while Excel has the file open**, and with downloads csm hardly opens
  it any more. Now:
  - While held, nothing more is written, and the rows it added count as
    listed (no Add offered again).
  - A download that shows `expect` clears it (no Excel needed; downloads
    stay every minute).
  - A read that closes the workbook cleanly clears it too.
  - A write Excel refuses (`exists` / `changed` / `twice`) while the
    rows came from a download is read again **through Excel**, which sets
    `pending` if it meets the upload dialog. The error says so.
- **Columns by title, not position**: the first visible sheet whose header
  row (first 5) has Ticket, Repo, Branch, Assignee, Status.
- **Other people edit it all day.** A row is found by its ticket + repo +
  branch + assignee + status, never by number. A write carries what each
  cell held when shown; anything else in it → nothing is written
  (`changed`). All checks, then all cells, then one Save (AutoSave off in
  that instance). New rows go right under the last filled one; the running
  number's formula is copied from the row above. Afterwards the sheet is read
  again: the toast says so when it could not be checked. Two rows of the
  user's that say the same are never changed.
- **Writes run in the background** (`startJob`, `/api/staging/jobs`). A write
  is a hidden Excel open + write + save + close, then the check on the shared
  file (≤ 30s of downloads, maybe an Excel read): seconds to over a minute,
  more when Excel meets its upload dialog (60s for a write). The Add dialog
  waited for all of it, could not be closed, and looked frozen. Now the
  request is checked at once (rows as shown, tokens, git, settings, Jira's
  facts reused from the dialog for 2 min: `factsOf`) and answered with a job
  (202); the dialog closes, the page asks `GET jobs` every 1.5s and toasts
  the outcome. One Excel at a time still (`turn`): a job behind another is
  `queued`, and `pending` is checked again when its turn comes (the one
  before may have left changes Excel could not upload). While a job is on
  its way its tasks are **busy**: step `stgWriting` (no button), no row
  buttons, `plan` / Add refuse them (409), the bulk dialog leaves them out.
  Without `background` the request waits for the job (tests).
- **Update the staging sheet** (`bulkInfo` / `bulk`, the "All tasks…" link
  in the STG popup, and a strip on top of the Tasks layout when 2+ tasks'
  steps ask something): every task's missing rows (status + tester per
  task) and every cell that can change, in one dialog. Ticked at first =
  what each task's step asks (the step's changes, the repos `stgAdd`
  names); Jira differences and older missing repos are offered unticked;
  Suggested / All / None. Everything ticked goes in **one** Excel write
  (`writeSheet` takes edits and adds together): one open instead of one
  per task, and all or nothing (one row not as shown → nothing written; the
  error names it, `exists` with its ticket when several tasks add that repo).
- **Read on demand:** when a page shows its tasks and the last read is older
  than `staging.every` minutes (15), **beside** GitHub (it used to wait for
  it: chips ~9s after a start). The floating button's
  `/api/tasks?summary=1` never starts Excel. Kept in
  `~/.claude/csm-staging.json`: the user's rows and which repos of a ticket
  are listed — nothing else of other people's rows is kept or sent.
- **Steps** (`stagingStep`, the most pressing first): `stgFailed` (QA
  Failed → fix, push, Back to In Batch) › `stgClose` (its PR to master is
  merged, or the ticket finished, while the row is still Selected / In Batch:
  staging keeps getting a released branch → QA Passed) › `stgPush` /
  `stgSelect` (in review: Waiting → Selected once everything is pushed) ›
  `stgAdd` (merged within 30 days, no row of anybody's: into develop →
  Add as Waiting; **into staging → Add as Selected**, the user's call).
  Shown next to the PR step, which stays; only "QA is testing, keep
  drafts" gives way. "Not needed on staging" = csm-state `stagingSkip`.
- **"Into staging"** (`taskRepos` `stagedAt` / `stagedInto`) = a PR merged
  into a Deploys environment's branch (`stageBranches`), or from a copy
  branch (`<branch>-staging` / `-develop`) into any other one: a staging
  batch branch. Real case: 4 tasks went `<branch>-staging` → batch branch /
  staging, PRs to master still drafts, nothing into develop, no row in the
  sheet — on staging (Deploys said STG ✓) with no chip and no reminder. A PR
  into another task's branch (stacked, no copy ending) does not count.
- **Pushed?** (`branchPushState`) asks the clone, without a fetch: commits
  ahead of origin, changed files, never pushed. No folder of the repo here →
  not known, and the dialog says "Not checked" — never "pushed".
- **From Jira:** due date, priority (Highest → High), and the tester only if
  exactly one of the settings' names is the Reporter or in a people field
  called Coworkers / Tester / QA. A tester somebody typed stays.
- **The branch** written = the head of the PR to master, else of the one to
  develop without its `-develop` ending. Compared with rows typed by hand:
  the same in all 18 whose PRs csm knows.
- Tests fake the sheet (`stagingDeps`: also `download`, `readXlsx`,
  `signIn`, `signOut`, `sleep` — else they would wait real seconds):
  none starts Excel or reaches SharePoint. Try writes on a local
  throwaway .xlsx, never on the shared one.

## Deploys (`core/deploys.js`, `agent/src/deployService.js`, `ui/public/deploys.js`)

Where each task's work is deployed: the Deployed steps of the progress bar
(the line under the PR / STG chips it replaced), a details popup, a
**Deployed** filter, the same strip in Today's plan, and **Copy status** (popup
and plan) for a report. Task settings › Deploys: ≤ 4 environments, each a name,
a branch and the workflow names whose runs deploy it (prefixes); empty = off.
The environment whose branch is the release branch (`rules.masterBranch`) is
the **release** one. Verified on a real team's repos (read-only):
- **The non-release branches are thrown away and rebuilt** (reset to the
  release branch by force-push, then work branches merged in again). So
  "merged into develop yesterday" says nothing about today: a ticket is **on**
  an environment only when it is in the branch NOW and the newest successful
  run of a deploy workflow built a commit that holds it.
  - Branch commits = `compare(release...branch)` (GraphQL `ref.compare`,
    `commits(last: 100, before:)` pages, newest page last; 1 point a page;
    ≤ 1,000 commits, `truncated` beyond). A key's newest commit = the newest
    one whose headline names it, or the head commit of one of the task's PRs
    (a branch stacked on another task's branch: `via <base>`).
  - A run's build holds the key when that commit is among the build commit's
    ancestors inside those commits; a build off the branch (rebuilt after a
    reset) is read once with its own compare and kept by SHA (`builds`).
  - Runs: REST `actions/runs?branch=X` — **grouped by `workflow_id`**, not by
    name: a run's `name` is its run-name and carries a version, so one
    workflow became two groups.
- **Release environment: by time, no compare.** A run builds the branch head
  as it was when it was **created**, so a PR merged at or before the run's
  `created_at` (first attempt; `run_started_at` moves on re-runs) is in it.
  One REST compare per task × workflow used to be ~600 calls a read.
- **Resets:** when a branch head moved, REST `activity?activity_type=force_push`
  (first time: the last 14 days); `compare(branch...before)` = what the push
  dropped; keys dropped and not on the branch now → **removed** (`lost`,
  who / when / since when), cleared when the key is back or after 14 days.
  Found on the first read and older than 12h → shown, not notified.
- **States**, worst first: fail (every run since its last change failed) ›
  gone (removed by a reset) › run (deploying) › wait (merged, not deployed) ›
  on › in (no deploy workflows set: merged only) › master › none. Several
  repos → the worst ("1 of 2 repos" when one has nothing). Its PR to the
  release branch merged and a non-release cell not `on` → `master` (that
  branch's own deploys failing said "STG failed" on a released task).
- **"Merge it again"** (`remerge`, kind `remind`): a non-release cell
  `gone`, the task not finished, its status in `rules.inProgress` ∪
  `rules.merged` ∪ `rules.inReview` (or none set). In progress counts: the
  user tests the work on DEV, and a reset left it with a red line and no
  button. Command = `deploys.remerge` with
  `{branch}` / `{key}`, run in the conversation that did the work (like
  every next step). Replaces "QA is testing". A reset event (kind `reset`,
  activity store via `activity.add`) → bell popup + Windows toast; its
  button runs the command for **that** reset's branch (`t.deploy.remerge`).
  **Not when the task is further along** (`aheadOfReset`): taken out of
  the first branch (develop) while it is in the staging branch (on / run /
  wait / fail) or In Batch / QA Failed / QA Passed in the sheet — QA tests
  it on staging, so there is nothing to merge again and nothing to tell
  (no step, no toast); the progress bar keeps DEV ticked with "not needed:
  it is on STG". A reset of the staging branch itself always counts.
  "Selected" in the sheet is not on staging yet, so it still counts.
- **Cost:** one aliased GraphQL query for every head, compares only for a
  head that moved, runs per repo × branch in parallel with them. Branch
  commits are kept in `~/.claude/csm-deploys.json` (`[oid,msg,at,...parents]`)
  with heads, resets, lost keys and builds (≤ 300): a warm read went 15–17s
  → 3.2s. Read on demand like the others (`deploys.every` minutes, 5) and
  by the popup's Refresh; the floating button's summary polling reads it too
  (gh only, no Excel), so a reset is told with no page open.
- Today's plan's tickets with no task here (done in another conversation)
  get cells too (`data.deploys.extra`, no step).
- Tests fake the reader (`deployDeps.deployReader`): nothing reaches GitHub.

## Deploy STG (`agent/src/envDeployService.js`, `ui/public/envDeploy.js`)

Tickets merged into staging sat in Auto's Watching list for hours when nobody
deployed. "Onto staging" now has **Deploy STG** (amber once the oldest waits
> 4h): what a deploy would bring, a heads-up to copy into the team's chat, and
Deploy now. Auto itself still follows its checklist: this only runs on a click.
- **Read from GitHub, not from csm's tickets** (`info`): per STG workflow, REST
  `compare(<last good build>...staging)` = commits (≤ 250) + files (≤ 300);
  keys in the headlines, title + assignee from Jira (`fetchOwners`). A
  service set in `deploys.services` with no change is left out; one csm knows
  nothing about is folded and unticked (4 on the real repo, 59 tickets
  behind). A key Jira does not know (UTF-8) is no ticket. ~10s on real data.
- **`start`** = `gh workflow run <id> --ref <staging branch>`, the only GitHub
  write in csm. Refused when the list is > 10 min old, the branch moved since
  (the message would be wrong) or that workflow is running. Then the runs are
  read every 20s; csm-state `envDeploy`. Never the release branch: the
  environment is `envRoles().stg`.
- **The message** is built on the page (`headsUp`, `doneText`; tests); the chat's
  link, time zones and "who is affected" live only in the settings. csm does not
  write to that chat: it copies the text and opens the link.
- **On one of two services** (`part`): "On STG (api) 12:04 · jobs not deployed
  yet"; it said "not deployed yet" for the whole ticket. It stays under "Onto
  staging": under QA, a ticket whose main service was the missing one left
  no Deploy button on the list.
- Tests fake `deployReader`; try real data only with `dispatch` blocked.

## Are the fix commits there? (`core/envCommits.js`, `agent/src/deployService.js`)

"On STG" used to mean "some commit of the ticket is there". After QA fails a
ticket the fix is pushed to the work branch, and nothing said whether it was
merged and deployed again. Now every commit of the work branch is looked for
on the environment. Verified on 15 real branches:
- **Work branch** = the head of the open PR to the release branch (not its
  `-develop` / `-staging` copy), read by head SHA (`st.work`), in the
  background after the deploys (`refreshing` while it runs).
- **Match** (`matchWork`, one to one, merges skipped): same SHA; author time
  + headline (a cherry-pick keeps both; another diff size = amended since:
  `changed`, not there); author time + size (reworded); headline alone.
- **Quiet** commits (`isQuiet`: only documents or tests, or, where services
  are set up, nothing of a service) are not counted. A test-only commit
  read as "not on staging" on a ticket QA had passed.
- **Services** (`deploys.services`: folder → words of workflow names): a
  change is `on` only when every workflow its folders need built it
  (`need`, `lacking`). Folder not listed → any deploy with it counts.
- State **`behind`** only where the task is tested now (staging once it is
  there or in review, else the first branch). Step "Fix pushed · N new
  commits not on STG" (runs `remerge`), then deploying, then **Ask QA**
  (`deploys.askQa`, `{key}` `{env}`). **Not needed** (`/api/deploys/skip`,
  csm-state `envSkip`) holds until a newer commit. Event `fixOn` once
  everything is deployed after a QA failure or after being behind.

## Select tasks (`ui/public/batch.js`, `agent/src/batchService.js`, `core/prGates.js`)

Filters › **Select tasks** (Tasks layout): ticks on the cards, quick picks
(due tomorrow, ready, on staging, all), a bar at the bottom. **One command
for all the ticked tasks**, not one conversation each:
- **Post PRs…** (`batch.post`, default the review command): per ticket its
  gates, read fresh from GitHub in one query (`fetchPrFacts`: draft,
  conflict, behind, CI, headings of `batch.sections`) + Jira, the staging
  commits, the review log. Not ready in Jira / no PR = can't be ticked;
  a conflict, red CI, commits missing or not read yet = unticked. csm posts
  nothing: the command checks again and asks.
- Placeholders `{keys}` `{rebase}` (`--rebase`) `{where}` (`--thread=<id>`
  or `--room`); a word whose value is empty is dropped. The template has no
  place for one → the dialog says so and disables it (else a ticked
  Rebase did nothing). A pasted link only gives its id (`threadIdOf`).
- **Ask QA…** (one environment), **Merge to STG…** (each in its own
  conversation, one click at a time: they know their branches), **Copy
  status**, **Watch** (csm-state `watch`; event `ready` when Jira says it
  is ready to release).
- `/api/batch/info|preview|start|watch` take keys of the tasks last sent,
  an action and choices; ≤ 12 keys; the command is built by the agent
  (`buildBatchCommand`). Runs in a new conversation, or the one the last
  batch of that kind ran in (`batchRun`).

## Review posts in the team chat (`core/teamChat.js`, `core/chatSends.js`, `agent/src/chatService.js`, `ui/public/posts.js`)

Was a release PR posted for review, in which thread, by which conversation?
The review log only knew what the post command wrote. Task settings › GitHub
› Team chat: an address + up to 5 rooms; either empty = off, and everything
is as before. Read only. Verified on 24 real posts of ten days:
- **API:** the chat's own CLI talks to `POST <site>/open-api/cli`
  `{command, payload}`, Bearer token; `{code: 200, response}`. `read` = the
  last ≤ 200 messages of a room, `thread` = one thread; neither marks as
  read. The token = the CLI's own file (`TC_CLI_TOKEN_FILE`, else
  `~/.config/<tool>/token` starting with `tcpat_`).
- **A post** = a message of the user's (`mine`) with GitHub PR links. Threads
  read: those in the last 200 messages with replies + known ones posted in
  within 14 days. What a read covers replaces what was kept (a deleted post
  goes); what it can't see stays (90 days). First read 5.8s, then 1.3s.
- **Kept** in `csm-chat-posts.json`: PR, keys, time, message ids, the
  thread's first line; no other text of other people.
- **Who sent it:** the CLI prints no usable message id, so by time: the
  transcript's send command (tool_use → tool_result) that was running when
  the post was made; two at once → the one naming the ticket, then the
  nearest. 24 of 24 found. Transcripts are searched as bytes (one is > 512MB)
  and only from where the last pass stopped. Not in branchHistory's cache.
- **`asks`** of a PR = its posts + the log's lines with no post within 10 min
  (`mergeAsks`). A failed read keeps the last posts, and "not posted" is only
  said after a read that worked (`chat.ok`); else the old wording.
- **`t.post`** (`postState`): over the open release PRs without a
  `skipPrLabels` label (those are left out of all of this, the user's call).
  One PR out of draft not posted → `none` ("1 of 2 PRs posted").
- **Shown:** the card's line ("Posted in Deploy 31/12 · …", "Not posted in X
  yet" + **Post PR**), a row per post in the PR details (Open thread, the
  conversation), Filters › **Review post** (per thread too; counts tasks).
- Tests fake it (`chatDeps`: get, loadToken, readSends).

## Terminal colours (`core/terminalTheme.js`)

- **CSM Dark / CSM Light** (csm's palette) go to Windows Terminal as a
  **fragment**: `%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\Claude
  Session Manager\csm.json`, written the first time one is used (or "Add them
  now"). The user's settings.json is **read** (JSONC: comments, trailing
  commas, maybe a BOM) for the scheme pickers, and **written only by the Tab
  bar button** (below). WT reads fragments at start-up.
- `wt -d <cwd> --colorScheme <name> -- claude …`: a new-tab option, so
  **before `--`**; through `wtEscape` like every wt arg. Other terminals
  ignore it.
- **Claude's own theme matches the tab:** whenever csm picks the colours
  (dark or light; not `off`) it adds
  `--settings ~/.claude/csm-claude-theme-auto.json` (`{"theme":"auto"}`,
  claude's "Auto (match terminal)"). Claude paints some boxes in FIXED
  colours over the terminal's default text colour — its light theme puts a
  clicked-open tool group (fullscreen tui) on #FCFCFC, its dark theme on
  #464646 — so a forced theme in a tab of the other kind is unreadable.
  That happened: csm forced `"light"`, the tab ended up CSM Dark (the user
  set it as WT's default; the tab did not keep `--colorScheme`), and the
  opened group was light text on white. Auto sends OSC 11 (+ DA1 as an
  end marker) at start and again after a DEC 2031 colour-change report.
  Verified in a hidden ConPTY (`@lydell/node-pty` with `useConptyDll: true`
  — Windows' own ConPTY swallowed the OSC 11 query) by answering as the
  terminal: light background → light theme, dark → dark, and a 2031 report
  switches it live. Not checked: whether WT 1.25 sends 2031 reports.
- Mode `follow` uses the page theme: sent as `theme` with every open /
  new / queue start (`placement()`), and `/api/ui-theme` for the widget's
  menu. Tests pass `installSchemes: false` to `createServer` so the real
  fragment is never written.
- **The tab bar (= title bar) is not part of a scheme**: it is WT's *theme*,
  one for the whole app, only in settings.json. Fragments can't hold themes
  (WT source `SettingsLoader::_parseFragment`: profiles, schemes, actions)
  and `wt` has no option for it — so a CSM Light tab sat under a dark bar.
  Task settings › Tab bar (also the widget's Terminal colours menu,
  `/api/terminal/tabbar {follow}`) sets `"theme": "CSM Follow"`, whose
  `tabRow.background` is `terminalBackground` = the pane in front, re-read on
  every focus change. Verified on WT 1.25: bar #F7F3EC above CSM Light,
  #1A1815 above CSM Dark, caption buttons and tab text switch dark/light by
  themselves. Inactive tabs get a grey veil (`#8080802E`): with
  `terminalBackground` they vanished into a row of the same colour.
  The edit is made **in place** (`editTabBarTheme`, a small JSONC scanner:
  comments, order, indent, CRLF kept; only `theme` changes + our entry in
  `themes`), checked to parse before writing, the file copied to
  `settings.json.csm-backup` first; the old `theme` value is kept in
  csm-state `wtThemeBefore` and put back by the same button — only while
  the theme is still ours. Tests pass `wtSettingsFiles` to `createServer`.

## Updates (`core/update.js`, widget menu)

`GET api.github.com/repos/<repo>/releases/latest` (generic User-Agent, no
token): newer tag → the `…Setup….exe` asset of **this repo's** release
download URL, with GitHub's `digest` (`sha256:…`). The packaged app checks
once a minute after start and every 12h, notifies once per version; the menu
item says "Update to version X…". Download → temp folder, hashed while
streaming, **deleted when the SHA-256 differs** (no digest → release page
only); then the NSIS installer is started detached and the app quits.
Verified on the real 0.5.1 asset (101 MB, digest matched).
- **It installs by itself** (`installArgs`: `/S --updated --force-run`): no
  wizard, and the app opens again. The wizard was easy to miss behind other
  windows: the user opened the old app again and looked for 0.13.0's settings
  in 0.12.4. Only for a per-user install (under %LOCALAPPDATA%); one for all
  users needs Windows' admin prompt, so it keeps the wizard.
- **Show the download.** 0.6.0 showed one notification, then nothing: on a
  slow line (~40 KB/s to GitHub's CDN, measured) the 0.6.1 update took
  ~10 minutes and looked like it did nothing, and quitting meanwhile lost it
  (a 3.5 MB partial file stayed in %TEMP%). Now, while it downloads:
  - the button's ring is the progress (`progressRing`, fabRing.js), and its
    tooltip and the peek say "72% · 73 of 101 MB" (`progressText`);
  - the menu has it, disabled, plus **Cancel the update**;
  - state goes out at most every 200ms, and the last update always goes out.
- **Give up when stalled:** no data for 60 s (`STALL_MS`), connecting
  included → error dialog. The partial file is closed and deleted (cancel
  too).
- **Clean up:** `cleanDownloads` removes `%TEMP%\csm-update-*` folders
  left by a cut-off download or by the installer that ran, with the quiet
  check a minute after start.
- **Tests:** `createWidget`'s `opts.updater` (check / download /
  canInstall) lets a hidden Electron run drive the whole flow.

## Desktop app = floating widget (`packages/desktop/src/widget.js`)

The desktop app is ONLY a round button that stays on top of everything (like
a chat widget) and opens the Sessions list — no main window, no Monitor /
Office (those are in the web UI). The list opens once at start, and again
when the app is started a second time (single instance).
The website does NOT have it (a Chrome PiP version was tried and dropped:
window regions can't be anti-aliased and lose the shadow — PR #29, closed).
- Three transparent, frameless, always-on-top `BrowserWindow`s, all loading
  pages the agent serves (same origin/token as the main window):
  - **button** — `ui/public/fab.html`, circle (S/M/L = 44/56/68px) + 12px
    room for its CSS shadow. `focusable: false`, so clicking it never steals
    the keyboard from a terminal. From `/api/live`: a **ring** with one
    segment per session working (green) or waiting (amber) — idle ones are
    NOT drawn (10 open terminals a day would otherwise be 10 grey
    segments); over 8 → one arc per colour (`ui/public/fabRing.js`, pure,
    tested from the desktop package). **Badge = one pill of parts**
    (`badgeParts`), each with its icon: a task has a next step (green play,
    `/api/tasks?summary=1`, every 60s), unread GitHub activity (blue bell
    + count), then the waiting count (amber), else the open count, at the
    corner. These were loose dots on the button (green bottom-left, blue
    top-left): ugly, and they said nothing about what they meant. The pill
    grows over the button and must stay inside the window: S gets a smaller
    pill (worst case 12 open + 9+ + next fits its 68px window), and docked
    (half tab) it starts in the visible half and runs out over the screen,
    away from the edge. Options: fade while nothing needs you; **dock** — released
    within 24px of a side edge, the window sits flush with that edge (still
    entirely on that monitor) and the page slides the circle half out of it,
    so a half tab shows; hover slides it back. Drag = the main process
    follows `screen.getCursorScreenPoint()` while it is held (a click is a
    release without moving). Position + options in `userData/widget.json`
    (`loadPrefs` validates every field). A pointer-less click (UIA Invoke)
    also toggles.
  - **peek** — `ui/public/peek.html`, `focusable: false`, shown inactive
    300ms into a hover and hidden 250ms after the pointer is on neither
    window; waiting + working sessions (idle folded into "N idle"); a click
    opens/switches like the list (`placeRect` from the main process). It
    reports its content height; `peekBounds` places it on the button's side.
  - **Right-click menu** (built per click from `liveSessionMap` + the
    agent's `/api/sessions?running=1` and `/api/tasks?summary=1`): Open the
    list, Switch to (Waiting / Working / Idle (N)), Routines (409 needNew →
    the list's New session dialog, routine id only), Start from Jira (N)
    (same 409 → dialog with the filter + key), New session…, After
    opening a session (keep the list open / close it), Button size, Fade,
    Dock, Notify, Shortcut, theme (the list's own theme button is hidden),
    Terminal colours, back to the corner, Check for updates…, Quit.
    Electron on Windows prints nothing to stdout from a test script: write
    the captured template to a file.
  - **Shortcut** `Ctrl+Alt+Space` (`globalShortcut`); taken by another app →
    the menu says so and offers others / Off. **Notifications** (off by
    default): a session turning `waiting` (registry polled every 2s);
    click → switch to it. `app.setAppUserModelId` = the installer's appId,
    or Windows shows them under the wrong name.
  - **panel** — the normal web UI with `?view=widget` (`body.widget`: the body
    is the rounded card with a real shadow, and the scroll container). Created
    once and only shown/hidden → instant; scale+fade from the button corner.
    The button turns into an X while it is open. **`html.widget` must be
    `overflow: hidden`**: with `visible`, CSS hands the body's overflow to the
    viewport — the page scrolled instead of the card, rows ran past its
    rounded bottom and the sticky header scrolled away. Its header is
    re-flowed by CSS into two rows (`.actions` → `display: contents`).
    **No Rescan button there** (the list refreshes itself every 15s): with
    the Today button on row 2 the 440px card was full to the pixel and
    Rescan dropped to a third row; the Jira / PRs label shrinks (…) first.
    **`html.widget` also needs a background IMAGE** (a transparent
    gradient): with no background on html, CSS paints the body's (the
    card's) background on the whole canvas, so the "transparent" margin was
    solid beige and the window a rectangle (v0.3.0–v0.4.0; `capturePage`
    alpha = 255 at the edge gives it away). `background: transparent` does
    not stop it.
  - **Every page shadow must fit in the 12px margin** (y-offset + blur +
    spread ≤ PAD, the button's also at its hover scale): the window edge
    cuts a bigger one into a hard grey band. `desktop/test/shadows.test.js`.
  - **The card clips what sticks out of it** (the body is the scroll
    container): a chip menu (task chip, routine ▾) opened near its right or
    bottom edge was cut off. `fitMenu` (`ui/public/tasks.js`) slides it left
    / opens it upward to stay inside the card (the window in a browser).
    In a row, the guessed key's Confirm / ✕ come right after the chip and
    only the "guessed from …" note shortens, so they never reach the open
    icon on a 440px card.
  - **On a meta line only the folder shrinks.** The task chip block and the
    branch keep their size, capped at the line's width (`max-width: 100%`).
    Letting the chip block shrink (0.5.0) made it draw past its box at full
    width: "4 task branches · not filed" sat on top of the folder path, and
    a shrinkable branch became "m…".
- The page side only exists with `window.csmDesktop` (`preload.cjs`, sandboxed,
  contextBridge, nothing but the widget calls) **and** `?view=widget` — in a
  browser none of it runs.
- **Fixed port 4778:** the page's settings (theme, last folder, layout) live
  in localStorage, which is per origin — on a random port each start they
  were lost. Busy → any free port.
- X / Escape fold it back. After a successful Open / Switch / Start the page
  calls `opened` (never `collapse`) and the app decides: menu **After opening
  a session** → Keep the list open (default) / Close the list
  (`closeOnOpen` in `widget.json`; the page gets it via `widget:panel` /
  `widget:prefs` for its toast wording). Warnings never fold it.
- Links (`target=_blank`, `window.open`: Jira, PRs) open in the default
  browser via `setWindowOpenHandler` → `shell.openExternal` (https only);
  the panel never navigates away from the agent's pages.
- Terminals opened from the widget: `place: true` + `placeRect`, following
  that option. **Close the list** → `terminalAreaBesideButton`: the work area
  minus only the button's column when it sits within 160px of a side edge.
  **Keep the list open** (default) → `terminalArea`: the full
  height beside the **list's column** (the panel window from `panelBounds`),
  on the side with more room; the whole work area only when neither side has
  320px (`terminalArea`, DIP → physical via `screen.dipToScreenRect`). Same
  rect from the list, the peek and the menu. Keeping only the button's
  column free (≤ v0.4.1) let the 440px card cover the terminal's side
  whenever the list was opened again. The agent
  takes `placeRect` from the request (four integers, nothing else) and the
  switch script puts the window exactly there (`PlaceIt`).
- Geometry is pure and tested (`widgetLayout.js`): the card goes on the
  button's side of the screen, above it (full height) when it is in the
  lower half, else below.
- **Start screen (`ui/public/startup.js`, `agent/src/startupService.js`,
  `/api/startup`)**, in the list's own card, once per app start (the panel's
  URL has `&start=<version>`, taken off at once). Measured before it: the list
  at 0.3s, filed again when GitHub came (4.3s), STG chips at 8.8s. Now the
  list is painted once, complete, ~5s after the start (GitHub is most of it).
  - POST starts every source that is **due** side by side, GET says how far
    it is. Sources not set up are not listed. `done` includes what the list
    needs after that: tickets only the open PRs name, git's "pushed?" of the
    sheet's rows (`prepare`: 0.7s, run while GitHub is read).
  - The page is `display: none` behind it (`body.starting`), so nothing can be
    clicked; the button's menu (Today's plan…, New session…, activity) skips
    it. A fixed overlay was no option: the card is scaled while it opens,
    and a fixed box then follows the card, not the window.
  - Opens without the rest after 10s or on **Open now** (`/api/tasks?now=1`:
    what has been read, no waiting), a toast says what is missing, and the list
    is painted again when it is in. A failed source: amber + since when its data
    is, 1.5s to read it.
  - While the PRs were never read, no step says "no PR yet" (`NO_PR_STEPS`).
  - `getSessions` shares a running scan (the page asks for three things at
    once: three scans of ~240ms); a change drops it (`dropCache`).
  - uPlot (Monitor) is no `<script>` in the page any more: app.js waited for
    the CDN, the widget too, which has no Monitor.
  - Testing the whole app unseen: import `desktop/src/main.js` from a script
    that stubs `BrowserWindow.prototype.show / showInactive / focus`,
    `globalShortcut.register` and `Notification.prototype.show`, with its own
    `--user-data-dir` and `CLAUDE_CONFIG_DIR`. A copied config folder has other
    paths, so the branch cache misses and every transcript is read again.
- Single instance (`requestSingleInstanceLock`): a second launch opens the
  running app's list. The app runs until Quit (button menu).
- Dev: `npm run desktop`. The Electron binary may need
  `node node_modules/electron/install.js` once. For driving the pages in a
  test, start it with `--remote-debugging-port=<port>` and use CDP. To test
  the main process without stealing focus, call `createWidget` with
  `openOnStart: false` from a small Electron script (button and peek only
  ever `showInactive`), and stub `Menu.buildFromTemplate` to inspect / click
  the menu instead of popping a real one.

## Claude Code on this computer (`core/claudeCli.js`, `ui/public/claude.js`)

Without Claude Code the list, Jira, GitHub, the sheet and deploys work;
opening / starting a conversation, Auto and Claude reading Jira comments
wait for it. csm **never installs** anything: it shows the official
commands (`INSTALL`) to copy. Verified on Claude Code 2.1.358:
- **Finding it** (`findClaude`): PATH (`where.exe`), then the usual
  folders (`~/.local/bin`, npm global, …), then the registry's user +
  machine `Path` (a fresh install is not on the agent's PATH until it
  restarts). `.exe` is preferred to an npm `.cmd` shim (`shim`: Auto
  needs the native one). `claudeStatus` = `--version` + `auth status
  --json` (only `loggedIn` + plan kept), 10 min cache, ~450ms.
  `claudeBinNow()` is the sync path for launching (`none` cached 60s): the
  old `resolveClaudeBin` cached a miss forever, so installing Claude while
  csm ran needed a restart.
- `/api/open` / `/api/new` answer 409 `needClaude` with no binary (a live
  session is still switched to). The page's `api()` opens the dialog on
  any `needClaude` (once per 30s); a strip above the list says it at start
  (hidden until the next start by its ✕).
- `features.auto` is false while signed out too — the dialog says which.

## Auto (`core/auto.js`, `core/autoGuard.js`, `agent/src/autoService.js`, `ui/public/auto.js`)

Today's tickets (≤ 12), each worked on by Claude in its own **background
session**, asking the user only what the checklist (Task settings › Auto)
leaves out. Off by default (no tickets); a new computer starts at
**Careful**. Verified end to end with the real Claude Code and a probe skill:
- **Each step** = `claude --bg --name "<KEY> · auto" --permission-mode auto
  --settings ~/.claude/csm-auto/auto.json [--resume <id>] "<cmd> KEY --auto
  --phase=investigate|implement"`; rounds: `<comments.fix> KEY --auto`
  (QA), `<rules.commands.feedback> KEY --auto` (review). The skills read
  `csm-auto/tickets/<KEY>.json` (`do` / `ask` = the checklist split by
  mode, phase, round, scope) and append `{key, phase, outcome, at, note?,
  card?}` to `csm-auto/results.jsonl` — that line (not the session going
  idle) says a step is done. Measured: investigate → planned in ~21s, the
  append needed no permission prompt.
- **`claude --resume <id> "…"` is refused on a running background session**
  (even idle: "That session is running in the background… claude attach /
  claude stop"). The next step is `claude stop <id8>` then `--bg --resume`
  (~1.5s); the conversation goes on under a **new session id** (printed as
  `backgrounded · <id8> · <name>`; `--session-id` is ignored with
  `--resume`), so the ticket file lists every id (`sessions`) and the
  guard finds the ticket by any of them. Full id: the live registry, else
  `claude agents --json`. Not found yet → the 8-char id is kept (the
  guard matches it as a prefix; the next tick swaps in the full one), and
  a resume with no full id is refused (a bare `--resume <id8>` would start a
  fresh conversation). While claude starts, the ticket file carries
  `launching {at, cwd}`: the guard takes the one ticket launching in that
  folder in the last 2 minutes for a session it does not know yet.
- **Background sessions are in `~/.claude/sessions`** (`kind: "bg"`,
  `nameSource: "peer"`, plus a `<pid>.<hash>.key` file — never read
  those). Waiting = registry `status: waiting`.
- **Bypass permissions** (`auto.bypass`, off by default, never in a setup
  pack): `--permission-mode bypassPermissions`, so Claude Code itself asks
  nothing. Verified on 2.1.358: the guard's **deny still blocks and its ask
  still stops the session** at `permission prompt` under bypass. What the
  checklist leaves unticked is still asked, by the skill (AskUserQuestion) or
  the guard. The auto-mode classifier is gone then, so the guard also looks
  at `Monitor` (a shell command), `WebFetch` (csm's agent) and
  `RemoteTrigger` (ask).
- **The checklist: Do it / Ask me / Skip** (`AUTO_GROUPS`, 22 things; `noSkip` /
  `noDo` where a choice makes no sense). One thing may stand for several ids of
  the ticket file (`gives`): the skills and the guard keep reading the old ids,
  `do` / `ask` / `skip` lists (`splitItems`). The ticks of ≤ 0.12 are read
  (`normalizeItems`); that version's staging sheet tick did nothing, so it comes
  back as Ask me. Presets: Careful, Up to DEV, Hands-off (all but `PEOPLE`:
  a comment naming somebody, a login, STG deploy, asking QA, draft off, sending
  a round). `auto.command` = a command of its own for the first two steps.
- **A post in the team chat is always asked** (`chatPost`: Ask me or Skip,
  never Do it). "Take the draft off, ask for review" on Do it led to the
  post command, and the guard did not know the chat's CLI at all: only that
  skill's own question stood in between. The guard asks for `tc send` /
  `edit` / `jira comment` (also `python … tc.py`, in wrappers and scripts)
  and for a chat MCP server's writes; reading passes.
- **Set aside** (`auto.unsure: 'aside'`): a skill's question is a result line
  (`outcome: 'question'`, `questions: [{q, item?, options: [{label, note?,
  go?}]}]`), not a stopped terminal. State `asks`, lane `aside`: it holds neither
  lane. The popup (`openAnswers`) shows all tickets' questions, first option
  picked; `/api/auto/answer` takes option numbers or ≤ 500 characters of the
  user's own words, checked against the line last read (`at`). Answers go into
  the ticket file (`answers`), **never into a command**; the same phase is sent
  again, before the others (`answered`), a round as the same round. An option
  with `go` puts its `item` into `do` for that phase only (`grants`), so the
  guard does not ask a second time. A login is still asked in the terminal: the
  browser closes when its session is stopped.
- `chosen` / `left` of a result line = what Claude decided by itself and what was
  left out, on top of the ticket's log.
- **A ticket in short** (`core/ticketBrief.js`, `agent/src/briefService.js`,
  GET `/api/auto/brief?key=`): what it asks for, done when, out of scope, on
  top of the popup a key opens (also "What it is" on each row of the Auto
  tab, before it is ticked). Tickets name it in any way (Done when, Expected
  result, Acceptance criteria), so Haiku reads the description once
  (`askClaude`, like the comments: stdin, no tools, schema) in
  `auto.lang`; kept in `csm-auto/briefs.json` by a hash of title +
  description + language (Jira's `updated` moves with every comment). No
  condition in the ticket → "The ticket does not say", never made up. No
  Claude → the description as written. "What Claude will do" = `plan`
  `{will, wont}` of the investigate result line.
- **Staging sheet: Do it** (`sheetStep`): after the DEV result csm does what the
  sheet's own step asks, through the same checks as the dialogs. A row QA failed
  goes back to In Batch only after a round that was sent while it said failed
  (`round.failed`) is done; each once per step sent; a refusal is told.
- **"It still asks me"** (30/12, two real tickets): every stop was the
  *skill's* question, none a permission prompt: "understood right?"
  (`skipConfirm` unticked) and scope / fix choices that already had a
  recommended option. Now `decide` = take the recommended choice and write
  it in the plan, the **Hands-off** preset (`full`) = everything but what
  reaches other people (STG deploy, ask QA, draft off) + bypass, and the tab
  names what **still asks**. A question is told 20s after it stands (it took
  up to 15 min: the tab opened with the step counted as told).
- **A skill's own files:** the guard refused `sed -n … SKILL.md` and
  `python ~/.claude/skills/x/a.py` as "changing" them, in every real run.
  Now a `sed` / `awk` that only prints (`onlyPrints`) and running a skill's
  own script (`runsOwnScript`) pass; writing there stays denied.
- **What the user sees** (`ui/public/auto.js`; v0.11–0.12.0 had its own
  header button and a flat popup of state names, nothing like the mockup
  agreed on, and nobody could use it — keep it like this):
  - **No header button.** Auto is a tab of Today's plan (`Plan | Auto`):
    sections (`sectionsOf`: continue from yesterday, in Auto now, QA failed,
    today's list, each Jira filter, other active tasks; a ticket is in the
    first it fits), a tick + Approve | Auto per ticket, one **Start auto
    (N)**. Nothing changes until that button (`changes` → one
    `/api/auto/edit`). What can't be ticked says why (open in a working
    terminal, past DEV, watched). The Today button shows `2/4` + a dot.
  - **"Auto today"** and **"Watching after DEV"** strips on top of the Tasks
    layout: one plain sentence a ticket (`sayOf`, never a state name) and
    the one button it needs (Go / Watch / Review / Start again). The strip's
    nodes are only replaced when their HTML changed.
  - **Cards:** AUTO chip, and while its session works or waits its sentence
    replaces the task's own line.
  - **Log** (`csm-auto/log.jsonl`, `/api/auto/log`): what csm did, merged
    with results.jsonl; a key click = one ticket's, History = days (60).
- **Clear the list / Start over.** A stopped Auto only had Continue, and Start
  was disabled with nothing ticked: yesterday's list could not be emptied.
  Now: **Clear the list** (strip; in the tab, untick all → **Take N off**;
  watched tickets stay) and **Start over** per ticket (`/api/auto/restart`:
  a key only; its session is stopped, else refused; the ticket is queued
  as if just added, so a new conversation investigates again). Not past DEV,
  not in a round (`canRestart`). It turns Auto on: the dialog names the
  tickets that go on too. **Continue** also sends again the steps that ended
  or failed; it used to switch Auto on and leave those standing.
- **A failed DEV step keeps the lane** (failed / ended / stopped by its
  skill: half of it may be on the first branch) until Start again, **Skip**
  (`skipped` = that step's `sentAt`) or **Mark done** (`marked` → watched).
- **`next`** on a queued ticket = the step it starts with: `qa` for one QA
  failed before Auto had it (always Approve), the step it stopped at after
  "Start again". Those wait for the DEV lane, not for the preparing one.
- **Every step is a new conversation** (a fork that starts with all of the
  one before), so a ticket had two rows with the same name. The page folds
  the earlier ones (`info.older`: the day's `sessions` + `from` in the log).
  Seen for real: the earlier session **ran again** 0.1s after `claude stop`
  (`spawned … (fleet)` in ~/.claude/daemon.log, so Claude's agent view, `←`
  in a tab; a plain `claude attach` tab just ends, tested). `reapOlder`
  stops such a one again: idle, not prompted since, at most twice.
- **Lanes:** preparing = up to `prepAtOnce` (2) investigations at once;
  the DEV lane = one implement or round at a time. Watching (after the DEV
  result): a `qaFix` progress item with a new comment id → QA round; a
  `feedback` item with a newer `toAnswer` → review round (signatures kept
  in `day.json` `sigs`, never twice); ≤ `maxRounds`, then "over to you".
  A review signature (`reviewSig`) = the newest blocking comment of
  `toAnswer` **and** `discussion` (an inline thread with no review summary
  is not in `toAnswer`) + the unresolved count; the task is found through
  `rollup` / `keys` (`taskOf`), so a sub-task's ticket finds its PRs. A
  round started by hand records the current signatures, so it is not sent
  again by itself. Done / PROD / approved with nothing to answer → stops
  watching.
- **Nothing stays silent:** a session idle > 90s with no result line (it
  may be asking something in its tab), a session gone, a failed run, a
  result `waiting` (**Paused**: waits on something outside it; keeps the
  DEV lane — unless `verify` is done: DEV passed, so it is watched and the
  lane is free; also when DEV was checked before a question and the step was
  sent again with the answer: that send has no `verify` line of its own, and
  such a ticket held the lane for good) → told once per step (`told`), Start offers that phase again.
  Idle because of its own background command or sub-agent (a deploy it
  watches: `waitsForBackground` reads the transcript's `backgroundTaskId` /
  `isAsync` without their `<task-id>` notification, ≤ 1h) = still working.
- **The guard** (`autoGuard.js`, copied to `csm-auto/guard-<sha12>.mjs`,
  Node built-ins only, a PreToolUse hook on Bash / PowerShell / Write /
  Edit / MultiEdit / NotebookEdit / Read / Grep / mcp__, `onFailure:
  block`) only answers **deny** or **ask**, never allow: release branch
  push / merge / deploy, `--force`, deleting, another ticket's issue /
  branch, claude.ai connectors, links outside the allowed domains, writes
  to csm's / Claude Code's own files, reading their secrets (also through
  the Read / Grep tools) → deny; a push of the work branch during a round
  (the "hard lock"), a PR to the release branch, creating a Jira issue, writing
  `.git/config` / hooks → ask. **A hook "ask" stops a `--bg` session** at
  `waiting` / `permission prompt` (verified) — csm then opens its tab
  (`wt -w csm-auto new-tab … claude attach <id8>`, once per 15 min) and
  tells (activity kind `auto`). Needs `node` on PATH (NO_NODE otherwise).
  - Something set to **Skip** is refused, not asked (`notDo`). A post that
    @mentions somebody asks unless `mention` / `askQa` is in `do` or it is a
    round (`mentionRule`); `roundSend` in `do` lifts the push lock of rounds.
  - **Only the release branch is strict** (the user's call: "DEV, STG need
    no strict rules, only master does"). Free, ticked or not: push / merge /
    PR / deploy into the first and the staging branch, deleting the ticket's
    own `-develop` / `-staging` copies, `--force-with-lease` on the
    ticket's branches (a rebase before the PR needs it; it cost the user a
    hand-typed push on both tickets of the first real day). The checklist's
    STG items still make the *skill* ask. Moving a ticket stays a checklist
    item.
  - **Unreadable is not refused for good** (`redo`; also a detached HEAD, a
    script the same line writes, a text it can't check): a branch, workflow or
    API path in a variable, a bare `--force` → deny with how to write it,
    so claude rewrites it and nobody is asked. 27 of the first day's 57
    stops were "cannot read". A variable set exactly once by a plain
    `X=value` in the line is filled in (`sureVar`); one set twice, in a
    loop, after `&&`, by `read` / `printf -v` or as a prefix is not.
    `python - <<'E'` that can only read (`onlyReadsCode`, an allow list) may
    read append-only files and transcripts. Sending to a DEV / STG host of an
    allowed domain passes (`testHost`).
  - Check a change to it on real calls: replay a day's transcripts through
    the old and the new guard and look at every verdict that differs (548
    calls: 21 stops gone, none new that was not explained).
  - **It reads the shell, not the text** (`parseShell`: quotes, `\` /
    backtick / `^` escapes, `$'…'` ANSI-C quoting, `#` comments, brace
    expansion `{a,b}`, globs, `$()`, redirections, heredocs, PowerShell
    here-strings, `; & && || | ( ) { }`). Variables set earlier in the line
    and `${X:-default}` are filled in (`expand`, `resolveWord`); `$(echo
    …)` / `$(cat <<EOF …)` too. Three independent reviews found ~150
    ways round earlier versions (`GIT_TRACE=1 git push`, `g\it push`,
    `git push origin {main,}`, `$'\x6dain'`, `c="git push …"; $c`, `echo …
    | bash`, `git rebase -x`, `GIT_CONFIG_*`, `-c core.fsmonitor=…`,
    PowerShell `& (…)`, NTFS `::$DATA` / trailing dots / 8.3 names, `gh
    api -X=DELETE`, GraphQL mutations, `--body-file`, `www.` links;
    then PowerShell `git push origin ('main')` / `a,main` / typographic
    quotes, `cmd /cgit …`, `powershell /e`, `bash -c -- …`, `bash
    <(…)`, `/dev/stdin`, `<<E"O"F`, `((x<<y))` read as a heredoc, `git
    push --repo=URL` / `host:x.git` / `ext::`, `--git-dir`, `send-pack`,
    `\\localhost\c$\…`, `Documents and Settings`, `FileSystem::`, a
    junction to the config folder, `cp x ~/.claude`, `node --eval=`,
    `python -Ic`, octal / `chr()` spellings, `sed s///e`, a `#` comment
    in GraphQL, `&#58;` in a link, `https://evil#@github.com`, …); each
    is a test (`core/test/autoGuard.test.js`). Paths are followed through
    links (`realish`: fs.realpath of the longest part that exists), and
    Claude's folder itself is never a destination nor the target of a link /
    drive / mount. **csm's own agent is never called** (its API can change
    what Auto may do, and `/` hands any local process the token): URLs to
    `agentPorts` (guard-config, 4778 + the running agent's port) are
    denied in commands, code and MCP tools. Wrappers that run another
    command line (`bash -c`, `cmd /c`, `wsl`, `env -S`, `npx -c`,
    `powershell -Command` / `-EncodedCommand`, `eval`, `iex`, `xargs`…)
    and scripts the session wrote are read too; code runners (`python -c`,
    `node -e`) ask when their code pushes, calls gh, or decodes something
    and runs it. What it cannot read (a program, branch or code built at
    run time, an unknown git / gh subcommand = maybe an alias, code piped
    into a shell) → ask, never pass; a path it can only partly read that
    may be one of csm's → ask. An implicit destination asks git
    (`@{push}`, the branch checked out); `gh pr merge` asks gh for the base.
  - **Everyday work is not stopped** (also tests): worktrees under
    `<repo>/.claude/worktree(s)`, `projects/*/memory`, reading csm-auto's
    ticket file, appending results with `>>`, annotations / GraphQL
    directives / e-mail addresses are no @mention, messages (`-m`,
    `--message=`, `--body`) are not paths, calls to this computer
    (`localhost:8080`), a repo's own scripts' HTTP calls (only inline code
    is judged), `node --check`, gradlew's `eval set -- $JAVA_OPTS` (in a
    script, unknown values are the environment's: asked only when that code
    or the command line reads as risky). A variable holding something
    unknown is unknown, not "any file". Replayed on 8,400 real commands of
    this computer's transcripts: the denies left are things Auto must not do
    (gh auth switch, `--delete-branch`, reading `~/.claude/sessions`).
  - **A loader runs it** (`hookArgs(file, sha256)`: `node -e
    eval(<base64>) guard-<sha12>.mjs`): it reads the file, checks its
    SHA-256 and imports exactly those bytes (a `data:` URL). A guard file
    that is missing, changed by one byte, emptied or broken answers deny
    for every call instead of passing silently. The name carries the hash,
    so an update never changes the guard a running session uses; other
    versions' guards are removed after 2 days. Verified with Claude Code
    2.1.358 in a throwaway repo (fake config folder): push denied, `git
    status` ran, Read of a fake `.credentials.json` denied, `curl
    127.0.0.1:4778` denied, a guard changed by one byte blocked `git
    status`.
  - **csm's files are read-only on disk** (`writeLocked`) and checked
    every tick (`tampered`): csm's guard by its hash; auto.json must be
    exactly one hook through the loader (`guardOfConf`: no
    `disableAllHooks`, permissions or second hook, the matcher still
    covers Bash / PowerShell / Write / Edit / mcp__) naming a guard whose
    hash its loader checks; guard-config.json (every field as written; the
    domains may only shrink); a ticket whose `do` grew →
    every Auto session stopped, tickets parked, files written again, one
    event. Only one csm agent moves Auto (`csm-auto/agent.lock`, pid +
    time, stale after 60s).
- **A step that cannot be sent parks the ticket** (`stopped` +
  `stoppedFrom` + the reason): retrying every 15s repeated the same error.
  Start sends that phase again (`startPhase`).
- **The day switch does not carry over**: `day.json` keeps yesterday's
  tickets, but `on` only counts on the day it was turned on — a computer
  started the next morning never resumes Auto by itself.
- Skills: the task / QA / PR-feedback skills learn `--auto` in the user's own
  skill folder (csm only passes the flag; a skill without it runs as a
  normal, asking run). The setup dialog says which ones know it.
- Tests fake the runner (`run`), `status`, `live`, `trusted`,
  `openTab`: nothing starts claude. A real check: a throwaway skill + key,
  then `csm rm` its transcripts.

## Set up csm + setup packs (`agent/src/setupService.js`, `ui/public/setup.js`)

One dialog: this computer (Claude Code, Windows Terminal, Git, gh, Node —
missing ones with the command to copy), import a pack, each part of the
settings (done / to do, with its Task settings tab), what Auto needs (start
folder trusted by Claude, skills that know `--auto`). Opens once on a first
run (no settings at all, `setupDone` unset in csm-state), else from Task
settings › App › Run setup….
- **A pack** (`.csmpack`, JSON, ≤ 8 MB): the team's settings (`SHARED` +
  the sheet's workbook / link / testers + the Jira site), the skills ticked
  (base64 files), and the Auto checklist **only when ticked at export
  (unticked by default)** — offered to the recipient as a choice, never
  applied by itself.
- **Secret-looking files never travel** (`looksSecret`: .env, keys,
  tokens, cookies, login states, auth.json / `.auth/`, `.mcp.json`,
  `.har`, `.pgpass`, `application-*.yml`, keystores, `.aws/` / `.ssh/`…): left out of an export (listed in the
  toast), dropped from a hand-made pack, ignored when comparing a skill, and
  the recipient's own ones are kept when a skill is replaced.
- **A skill that differs is moved to `~/.claude/csm-skill-backups/<time>/`**
  — outside `skills/`, or Claude Code would load the backup as a second
  skill of the same name. A skill named twice in a pack is installed once.
- The Jira site moves only while no token is stored (the token is only
  ever sent to the site it was saved for) — also when a token was saved
  with no site yet.

## Where a task is (`core/progress.js`, `ui/public/progress.js`)

A task card said the same things in four places (PR chips, STG chip, deploy
line, next step) and still did not say where the task was. Now one bar:
four phases **DEV › STG › PR › PROD**, a tick per step, and ONE line under
it — the most pressing thing to do (with its button) or what it waits for.
A click on the bar opens every step. Those four parts are gone from the
card and from Task settings › Cards. Verified on 16 real open tasks: every
one landed in the phase the user put it in by hand; a 464px card went
341px → 226px.
- **Steps:** DEV Investigate · Code · On DEV · Tested on DEV; STG On
  staging · Deployed · QA asked · QA passed; PR Ready for review · Comments
  answered · Approved N of N; PROD Merged · Deployed · QA asked (PROD) ·
  Done. Tick states `ok` / `cur` (blue) / `x` (red) / `w` (amber: needs you
  in a later phase, e.g. review comments while QA tests) / `skip` (striped:
  no DEV round) / not yet.
- **The phase follows the Jira status** (`rules.inProgress` → DEV,
  `inReview` → STG, `ready` → PR, PR to the release branch merged or
  `rules.released` → PROD, finished → done; no status → guessed from what
  was merged). **Steps follow GitHub, the sheet and the deploys.** Real
  flow: tickets skip the DEV round (straight to staging), so a step with no
  sign is `skip`, not a bar stuck at DEV. "Selected" in the sheet is not on
  staging yet (it waits for a batch); In Batch / merged into staging is.
- **Environments by role** (`envRoles`): Task settings › Deploys' env on
  the first branch = DEV, on the release branch = PROD, the first other =
  STG. Their names label the phases.
- **Approvals:** `approvalsNeeded` (Task settings › GitHub, 1–5, default 1)
  per PR to the release branch, counted from `approvedBy` (people whose
  latest review approves). A team can ask for 2 where the repo rule asks
  for 1, so `reviewDecision` alone only counts when 1 is needed. Shown per
  PR: `api #12 1/2 · web #7 2/2`.
- **Items, most pressing first** (kind `bad` › `action` › `remind` ›
  `wait`, the current phase first): the existing steps (`nextStep`, the
  sheet's `stagingStep`, the deploys' `remerge`) get a phase, a short line
  (≤ ~45 chars) and a short button label (Answer, Ask review, Open PR,
  Merge again…); progress adds its own (deploy failed → Open run, removed
  by a reset, waiting for review 1 of 2, ask QA to check PROD…). The card
  shows the first; a phase with something to do that is not the current
  one gets an amber count; the popup lists them all. Buttons run what they
  ran before (`runStep` in the conversation that did the work, the sheet's
  dialogs); the full command shows only ≥ 601px and in the tooltip.
- **Popup:** each phase with its steps and their notes; the STG phase holds
  the staging sheet's rows and buttons (`staging.sheet`: Refresh, Open the
  workbook, Add…, Not needed); the PR phase links to the PR details and the
  foot to the deploy details (with Copy status) — each opens in place of
  this popup under the same bar. Unread GitHub activity = the blue dot on
  the PR phase.
- **GitHub not read yet** (start-up): `progress.pending`, the bar greyed
  and no line — "no PR yet" is not known then.
- **Group by phase** (Cards › List, default on): the active tasks under
  DEV / STG / PR / PROD headings ("STG · 6 tasks · 2 need you"); off = the
  old order. A re-render, not a class.
- Pure and tested (`core/test/progress.test.js`); attached last in
  `/api/tasks` (after the sheet and the deploys), not for the floating
  button's summary.

## Quiet mode (`core/quiet.js`, `/api/quiet`, `ui/public/quiet.js`)

On days off csm only manages sessions: nothing outside is read by itself
(Jira, GitHub, sheet, deploys, chat, comments + Claude reading them, activity,
the update check), no plan reminder, and Auto sends no new step (what runs
goes on and is told). Days: `settings.quiet.days` (Task settings › App, none
by default, never in a setup pack); the switch (strip, settings, the button's
menu) = csm-state `quiet` `{on, at}`, its end worked out from `at`
(`quietState`): on = until switched off or the next quiet days end; off on a
quiet day = until midnight.
- **One gate, in server.js** (`quiet(settings).on`) before every `ensureFresh`
  / `maybeRead` / `maybeCheck` / `startup.begin`; **a new source that is read
  by itself needs it too** (`agent/test/quiet.test.js` counts the readers).
  Clicks still read: Read now = `?force=1`, the Refresh buttons, dialogs.
- The last data stays on screen; the PRs are not kept on disk, so an app
  started on a quiet day has none until Read now (greyed bars, the strip says so).
- The floating button then counts sessions only (no next step, no bell).

## Show on cards (`ui/public/cardView.js`, Task settings › Cards)

A task card had grown to ~10 lines (related tickets, summary, PR + STG chips,
via, deploys, next step, then per conversation folder, branch, time, id,
title source, last prompt, "linked by you"). Task settings › **Cards** picks
which parts show: presets **Full / Compact / Minimal** or part by part. (An
eye button in the filter bar came first: dropped, it looked out of place.)
The PR / STG / via / deploy / next-step parts went with the progress bar
(always shown); a choice saved for them is dropped (`normalizeCard`), so an
old Compact is still Compact. Cards › List › **Group by phase** and
**Follow the terminal in front** are here too (off = `front: 'hide'`; every
preset leaves it on).
- **Per window kind, in localStorage:** the widget (`csm-card-view:widget`)
  starts Compact, the browser (`csm-card-view`) Full. Not in the settings
  file (`TAB_SETTINGS.cards` is empty), but it waits for the dialog's Save
  like the rest: the tab gets the unsaved dot through `extra`, Save calls
  `commit()` first (local, kept even if the agent refuses a setting),
  Cancel drops it. A stored `{}` is Full, not the default.
- **The tab explains itself:** a made-up sample card (`sampleCard()`, key
  shape `ABC-123`, the list's own classes, `inert`) follows the choice,
  and every part has its picture built from the same snippets (`SAMPLE`,
  `partHtml`): faded + striped when hidden; the "Needs me" parts show two,
  **When it needs you** / **Otherwise**, the second faded under Needs me.
  Snippets are fixed strings of ours (`<template>`), never data. A test
  keeps every part in the sample and only made-up keys in it.
- **Classes on `.cv-root`** (`#list` and the sample), not a re-render:
  `cv-h-<part>` hides. (`cv-n-<part>`, "Needs me", went with the parts the
  progress bar replaced; no part has it now.) `render()` =
  `renderList()` + `cardView.apply`. Only `cv-h-*` / `cv-n-*` are swapped
  on a repaint: stripping every `cv-*` once took `cv-sample` off the sample.
- **`tidy`** then marks `.cv-empty` the boxes whose children are all hidden
  (`.chip-wrap`, `.task-info`), innermost
  first, or an empty PR line / info block kept its margin.
- Key, Jira status, live badge and the open button always show. Folder is
  hidden only inside task groups (Recent needs it). "How it was filed" hides
  only a sure key's note (`.key-src.sure`): a guess keeps "guessed from …"
  next to its Confirm / ✕.
- Measured on real cards in the 464px widget: one went Full 385px → Compact
  267px → Minimal 179px.

## Web UI build/serve notes

- Static files served by the agent with `cache-control: no-store` → editing
  CSS/JS shows up on reload, no rebuild. The desktop `.exe` bundles a snapshot,
  so UI changes need `npm run desktop:dist` to appear there.
- Token is injected into `index.html` via the `%%CSM_TOKEN%%` placeholder
  (deliberately not a JS identifier, so `replaceAll` can't corrupt a variable).
- Full-page scroll: `body { min-height: 100% }` (NOT `height: 100%`, which
  clamps body to the viewport and breaks sticky bars on scroll).
- No emoji in the UI — inline Lucide SVG sprite + `icon(name)` helper.
- **Two button sizes only** (`.btn`, styles.css): 38px in dialogs and form
  rows (= a `.field-input`), 28px (`padding: 3px 10px; font-size: 12px`, or
  `.btn-sm`) in lists, cards, strips and settings sections. ~10 different
  paddings had grown, so a button beside an input was 4px shorter than it.
  A button beside an input is as high as the input. Every checkbox is csm's
  own (one `input:where([type="checkbox"])` rule, 16px); moving to trash has
  the trash icon.
- **Back to top** (`toTop.js`): a round button at the bottom right, inside
  `#view-sessions` — so it moves into the pinned window with the list and is
  gone on Monitor / Office and behind the start screen. Shown past
  max(300px, 60% of the view). What scrolls differs: the widget's card
  (body), else the page (browser, pinned window). Raised above the "In
  front" pill and the toast (`body:has(…)`): both sit at the bottom and are
  as wide as the 440–480px windows. A re-render can cut a smooth scroll
  short, so 900ms after the click it jumps the rest of the way — unless the
  user scrolled by hand meanwhile.
- **No `<datalist>` for options with a label** (New session › Task is its
  own list, `.combo`): Chromium/Electron draws value and label on one line
  and a long Jira summary ran over the key.
- **New session › Task lists the "From Jira" tickets too** (`taskOptions`):
  active tasks with conversations (newest first, ≤ 30), then the saved
  filters' tickets not among them, folded ones included, another team's
  project (`skipProjects`) not. It used to list only tasks that already had
  a conversation, so the ticket a new session is usually for said "None of
  your tasks matches". A ticket of a filter starts with that filter's command
  (`{kind: 'filter'}`, also counted as started from the queue); one whose
  project is not a task key is started but not filed (no `taskKey`: the
  agent refuses it).
  A full key in no list is looked up 300ms after typing stops
  (`/api/task/preview`: GET, cache first, saved site, task-key projects
  only) for its status + summary, which also fill Name.
- **The toast is centred with `left` + `right` + `margin: auto` +
  `width: fit-content`**, not `left: 50%` + `translate(-50%)`: a fixed box at
  `left: 50%` gets at most half the viewport, so in the 440px widget card
  its text was a ~150px column. Long titles in it go through `shortTitle`.
- **Task settings has 11 tabs** (`settingsTabs.js`; it was one page of 4,700px,
  6,700px in the widget). The dialog keeps one size and only `.st-body`
  scrolls. One Save for all: a dot marks each tab with unsaved changes
  (`TAB_SETTINGS` says which settings are whose; a test checks that every
  setting is on exactly one tab — **a new setting must be added there**), and
  a value the agent refused opens its tab. `openSettings('today')` opens one.
- **Settings file (Task settings › App):** **Export** downloads what is
  SAVED (not what is being typed; the line says so when tabs have unsaved
  changes) as `{csm: 'settings', version, exportedAt, settings, cards}` —
  `cards` = this window's Cards choice. The Jira token is never in it.
  **Import** takes that file or a bare `csm-settings.json`, has the agent
  check it (`/api/settings/check`), fills the dialog (`fill`) and changes
  nothing until Save: the unsaved dots say what the file changes, and
  what was not valid is listed (`dropped` over `overlay(kept, file)`).
  **A file never moves the Jira site while a token is stored** (the token
  is sent to the saved site): the site is kept and the line says why.
  In Electron the download opens Windows' Save dialog (no `will-download`
  handler); a test sets the path through `will-download`.
- **A menu inside a scrolling list hangs on the overlay** (plan.js
  `showMenu`): in the row it was clipped — with one ticket in Today's plan
  the list is 60px high and the ▾ menu could not be seen.
- All dialogs are `.modal-overlay` with one z-index, so a later one in the
  DOM covers an earlier one: the confirm dialog (`#modal-overlay`) is raised
  above them because Task settings › Trash opens it from inside a dialog.

## Building the .exe (Windows)

`electron-builder` extracts `winCodeSign` which contains macOS symlinks →
needs **Windows Developer Mode ON** (or admin) or extraction fails. If a build
errors on `app-builder.exe` ENOENT, run
`npm install app-builder-bin --no-save --force` once. Electron binary can be
fetched via `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`.
`release/` is gitignored.

## Conventions

- Keep ESM JS + JSDoc; no TS, no bundler.
- Tests: `node:test`, no external deps. Run `npm test` before committing.
- When testing delete/launch against real data, use **throwaway** sessions —
  never delete the user's real conversations.
