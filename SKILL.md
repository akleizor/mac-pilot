---
name: macpilot
description: "Operate any macOS app in the background, the way a person would but without taking the user's pointer, keyboard focus or front window: read a window, click (left, right, double), drag, scroll, type, press keys and shortcuts, choose menus, screenshot one window, answer password and permission dialogs. Works on native apps and on Electron/Chromium apps (TradingView, Lark, VS Code, Discord, Chrome), on canvases through window-local points, and inside web pages in Chrome, Edge, Brave or Safari through JavaScript in any tab. Use instead of screenshot-driven computer use for anything on this Mac ('configure X in app Y', 'move the line on this chart', 'approve the admin password prompt'). Websites in the agent browser go through browser-ops; the iPhone through iphone-ops."
---

# macpilot

`M=<this skill folder>/bin/macpilot`. Every command takes `--app NAME` (exact app name,
bundle id, or pid); `$M apps` lists the apps that have a window. A system file picker
(Open/Add in System Settings) is a separate process with no app entry: pass its pid,
from `pgrep -f com.apple.appkit.xpc.openAndSavePanelService`. If this skill folder has a
`references/` directory, read the file there that matches the task: it holds this
machine's own notes.

| Command | Does |
|---|---|
| `dump` | Controls as `@N [Role] "label" = value (state)`, then the window's text and the app's other windows; `--json` for scripts |
| `wait TEXT` | Until a control, the window title or its text shows TEXT (`--gone`: until it does not); `--timeout S`, default 30 |
| `click <@N\|label>` | Press a control, or select a list or sidebar row; `--right` / `--double` |
| `click --at X,Y` | Click a window-local point (canvases: charts, maps) |
| `drag --at X,Y --to X,Y` | Drag between window-local points |
| `scroll <up\|down\|left\|right> [@N\|label]` | Scroll the window (`--lines N`, default 5; `--at X,Y`), or bring a control into view |
| `type <@N\|label> TEXT` | Set a field; `--secret ENVVAR` reads the text from the environment |
| `--window TITLE` | On any command: that window (exact title, else the one title containing it) instead of the focused one |
| `--wait S` | On click/type/scroll: how long to look for a missing label (default 3 s); `--wait 0` refuses at once |
| `key <combo>` | `return`, `escape`, `tab`, `cmd+a`, `cmd+shift+n` … sent to that app |
| `menu "File > New"` | Choose a menu-bar item |
| `shot FILE.png` | Screenshot the window, even covered or on another Desktop (Screen Recording) |
| `ocr` | The window's text as `X,Y<tab>line` in window-local points, read on-device, popups over it included: for apps whose `dump` is empty |
| `record FILE.mov` | Video of the window, even covered, in the background (`--seconds N`, default 30) |
| `open` · `apps` | Launch in the background · list apps with a window |
| `plan FILE` | A JSON plan: deterministic steps, checked postconditions, one bounded recovery |
| `flow "GOAL"` | Inner hand-eye agent subprocess (`--effort low`, dynamic label batches, `AXObserver` live eyes, any LLM via `MACPILOT_FLOW_*` / `--provider` + `--model`) |
| `setup` | Build the driver, ask for Accessibility once, check the decision model |
| `js [--url PART] CODE` | Browsers: run JavaScript in the front tab or the first tab whose URL has PART |
| `tabs` | Browsers: every tab's title and URL |

```bash
$M dump --app "System Settings" && $M click --app "System Settings" Bluetooth
$M type --app "System Settings" Search "Night Shift"
$M shot --app TradingView /tmp/tv.png && $M drag --app TradingView --at 620,410 --to 620,380
```

## Rules

- **Never take the user's front.** Every command works with the app behind other
  windows: the pointer, keyboard focus and front app stay put. Do not activate,
  raise or `open -a` an app, do not send keys through System Events (they land in
  whatever is in front), and do not use screenshot-and-click computer use on an
  app `macpilot` can reach. Bring an app forward only when the user asks, or with
  `--front` when nobody is using the Mac (below). (A menu item
  that opens a window can still bring its app forward: Finder "New Finder Window" did.)
- **Never wake or hold the physical display.** Agent work uses the existing
  BetterDisplay virtual display `MacBookScreen`, ordinary background Accessibility,
  or `macpilot vnc`; none needs the room lit. Do not run `caffeinate -u`, `caffeinate -d`,
  `caffeinate -dimsu`, or another display-wake command. A sleeping physical display
  is not a blocker and needs no restoration when the work ends.
- **Split Outer Brain vs Inner Hand-Eye (no micro-turns).**
  - **1–2 known deterministic steps**: chain them in one shell call (`&&`), checks included (0 extra LLM calls; an outer turn costs 10–30 s while an action costs 0.1–0.3 s).
  - **Multi-step, exploratory, cross-dialog, or visual/canvas UI work**: delegate the whole UI sub-goal in **one** call to `macpilot flow --app NAME "GOAL"` (pass `--value`/`--secret` for credentials so values stay local). `macpilot flow` runs as its own lightweight inner agent (`--effort low`, auto-escalating on stuck/zoom), keeping the outer high-effort agent's context clean and avoiding outer micro-turns. Run `macpilot flow --help` for full options; configure its model independently via:
    - Provider API: `MACPILOT_FLOW_PROVIDER=<anthropic|gemini|deepseek|openai|openrouter> MACPILOT_FLOW_MODEL=<id>` (+ provider key or `MACPILOT_FLOW_API_KEY`)
    - Gateway / Ollama: `MACPILOT_FLOW_URL=<base-url> MACPILOT_FLOW_MODEL=<id>` (+ optional `MACPILOT_FLOW_API_KEY`), or pass `--provider`/`--url`/`--model`/`--effort` inline.
- **Look, then act.** A prompt may or may not come, with or without a password field:
  `dump` (or `wait TEXT`) and act on what is there, never on what you expect. A label
  you know may be missing takes `--wait 0`, so its absence costs nothing.
- **Branch on the exit code, not the text**: 0 done, 1 error, 2 usage, 3 not there
  (app, window, control, stale `@N`), 4 `wait` timed out, 5 busy. Messages go to stderr,
  with a `retry:` line: 2–5 did nothing, so run it again; after 1 the action may have
  landed, so `dump` before you retry.
- **Actions on one app take turns** across agents (a lease on the app's pid, so its
  name, bundle id and pid share one; released when the action ends, taken over after
  30 s if its holder died); reads never wait. `--front` and `type --keys` also take
  turns on the screen's one front, so two agents never type into each other's app.
- **Refs are yours alone.** `@N` is checked against your own last dump, kept per
  agent session (`MACPILOT_SESSION`, else the agent's session id), so two agents on one
  app never read each other's numbering.
- **Verify every step** from a fresh `dump` (a field value, a row status, the
  window title) or a `shot`. Never trust an exit status: a "clicked" with no
  effect cost the most time.
- **Never send, buy, sell, delete or sign out** unless asked for that exact action;
  test orders on demo or paper accounts. Stop after about 3 failed tries of one
  approach and report.

## Browsers

In a browser that allows JavaScript from Apple Events (table below), `dump`, `click`,
`type`, `scroll` and `key return` work on the page itself, about 0.2–0.3 s each, with
no window shown: `dump` lists the controls in view with refs and window-local
centres (`x,y`, ready for `click --at` and `drag`); a label is found anywhere on
the page, off screen too, and a lookup waits up to 8 s for a control the page adds
late. `tab`, a click, Enter and typing wait for what they started: a new page
until it has content, and either way until the page holds still. To search a
site, open its search URL (`tab "https://site/search?q=…"`) when it has one:
no typing to go wrong. `click --real`
clicks with the mouse at the control, for pages that ignore script clicks. `js`
runs any script in the tab (the last expression is printed; promises are not
awaited); open a page with `js 'location.href="…"'`. `--url PART` picks a tab.
A browser that blocks JavaScript gets the Accessibility path instead, slower.

Work in your own window of the user's browser: `tab URL` makes it once (the
browser brings it forward for a moment, then the front goes straight back) and later
calls change its page. Every command then aims at that window, so the user keeps
using their own windows and tabs. Least to most noticeable, prefer the first that works:

1. Page JavaScript in your window (`dump`, `click`, `type`, `js`, `tab` after the
   first): nothing on screen changes. `shot` and `record` also show nothing.
2. Mouse and key gestures (`click --real`, `click --at`, `drag`, `type --keys`): the
   window is not raised, but the browser is made active for a moment.
3. The first command on a fully covered Chromium window moves it until a corner
   shows, then back (about 0.2 s, once per window).
4. Making the window (the first `tab`): it comes forward for a moment.

Speed comes from chaining: write the whole task as one shell call (`&&`), checks
included, or as one `js` script. On the web, `flow` with Jev was slower (about
2 s per decision) and picked wrong steps, so you choose the steps.

| Browser | `js` needs, once |
|---|---|
| Chrome, Edge, Brave | View > Developer > Allow JavaScript from Apple Events |
| Safari | Settings > Advanced > Show features for web developers, then Develop > Allow JavaScript from Apple Events |
| Dia | Started with `--enable-applescript-javascript` |
| Firefox | Not possible: use gestures |

Safari pages in a covered window run throttled (WebKit marks them hidden), so
Safari is slower in the background than Chromium browsers.

When `js` is blocked, say once which setting would make it faster, then carry on
with gestures; never change a browser setting yourself. The first `js` to a browser
makes macOS ask the user to allow the terminal to control it (Automation).

Fall back to AX gestures (`dump`, `click`, `type --keys`, `click --at`) when a
page script cannot reach the thing or the page ignores it: canvas editors (Google
Docs and Sheets body text), cross-site iframes (payment and sign-in boxes),
`chrome://` and PDF pages, buttons that only take a real click (`isTrusted`),
native file pickers and drag and drop. Those gestures arrive as real input. A
CAPTCHA or a "verify you are human" check goes to the user, never a solver.

```bash
$M tab https://example.com --app "Google Chrome" && $M dump --app "Google Chrome"
$M dump --app "Google Chrome" && $M type --app "Google Chrome" "Search" "Lantau Island" && $M key return --app "Google Chrome" && $M dump --app "Google Chrome"
$M js --app "Google Chrome" --url docs.google.com 'document.title'
echo 'document.querySelector("#q").value="x"; document.forms[0].submit()' | $M js --app "Google Chrome"
```

## Targets and apps

- **Targets.** A label matches exactly, then by unique substring, among the
  controls the command acts on (fields for `type`). `@N` is the Nth control of the
  last `dump`, and a fresh read must still show the same label and role in that
  slot, or it is refused. Same-label controls (a "Cancel" on every row) follow row
  order: before a confirming click, check the `@N` sits on the row you mean.
- **Chromium and Electron apps** ignore AX presses and drop keys unless active.
  `macpilot` detects them (and any control inside a web area), clicks the control's
  centre through SkyLight, marking the app active without raising it, sends keys
  the same way and presses the menu item a cmd shortcut is bound to. It switches on
  the app's page accessibility, so a covered window still reads and types, and it
  keeps a window that is visible when first read awake once covered.
- **Scrolling a Chromium app** goes by arrow keys (its page ignores synthetic
  wheel events unless in front), so it scrolls whatever has focus: after `type`
  into a field, the arrows move the caret instead. `scroll down @N` brings that
  control into view by an AX action, on any app.
- **Canvases** (charts, maps) have no controls: `shot` the window, find the point
  in the image, `click --at` / `drag --at … --to …` in window-local points, then
  `shot` again to confirm. `shot` prints the image and window sizes: on a Retina
  display divide image pixels by their ratio to get window points.
- **Which way in.** Take the first that works, and never ask the user to do it:
  1. `dump` reads controls: act with `click`/`type`/`key` in the background. Native,
     Electron, Qt, Java and iOS apps all read here (checked 2026-11-24).
  2. A browser page: the same commands go through page JavaScript.
  3. A canvas (charts, maps): `shot` the window, act `--at X,Y`.
  4. `dump` is empty (WeChat 4.x, CEF apps such as Futu): `ocr` reads text with points
     (the first run loads the model, about 20 s), and input needs `--front`. An Electron
     app's tree can come a few seconds late: dump again before you fall back.
  5. No window at all (menu-bar apps) or nothing readable: use what `macpilot` prints under
     `other ways in`: the app's AppleScript dictionary, URL schemes or bundled CLI, or the
     app's own scripting (Blender's Python).
  WeChat-like apps ignore background clicks and keys: use `--front`, or activate the app
  for one chained call and hand the front back. A popup (a search dropdown) closes when
  the app loses the front, so open and pick it in the same call.
- **Text-only lists** (a chat list) have no buttons. Use the app's own search
  (`key cmd+k`), type, `key return`, then verify, e.g. by the input field's label.
- **Launching.** Most apps take the front when their first window opens, `open -g`
  or not; `macpilot open` watches for 1.5 s and hands it straight back. Prefer apps that
  are already running.

## Dialogs and the system

- **Password prompts.** An admin dialog belongs to `SecurityAgent`, a permission
  alert to `UserNotificationCenter` or the requesting app, an open/save panel often
  to `com.apple.appkit.xpc.openAndSavePanelService`: find the owner with `$M apps`,
  fill its field and click its button:
  ```bash
  PW="$(your-password-tool)" $M type --app SecurityAgent Password --secret PW \
    && $M click --app SecurityAgent "Allow Access"
  ```
- **`type --keys`** types real keystrokes globally, for sign-in sheets drawn by
  another process (they show a value but never submit it). It refuses unless the
  app is in front, so use it only when the user has brought the app forward.
- **`--front`** on `click`, `click --at`, `type` and `key` is the answer when
  background input is ignored: macOS password boxes (Passwords "Passwords Is
  Locked", Keychain), a field that fills but never submits, or a control `dump`
  cannot see (Passwords' toolbar Edit; click it `--at X,Y` from `shot`). It
  brings the app forward, refuses unless it really is in front, sends HID-level
  keys or a real click (the pointer goes back afterwards), then hands the front
  back. It takes the session's front for about a second, so use it only when nobody is
  at the Mac. A sleeping physical display stays asleep: work on BetterDisplay
  `MacBookScreen`, or use `macpilot vnc` for a session that ignores background input. Type
  and submit in one call (`--submit`
  presses Return in the same front session; a separate `key` call loses the
  field). A secure field shows no value in `dump` either way: check the result,
  not the field. Never answer "cannot type into it" before trying `--front`:
  ```bash
  PW="$(your-password-tool)" $M type --app Passwords Password --secret PW --front --submit
  ```
- **Permission prompts** ("X would like to access files on a removable volume",
  "find devices on local networks") are expected, not discovered: run anything
  that may raise one (the first run of a new build or install, a job touching an
  external disk or the LAN) inside `$M allow [--for NAME] -- CMD`. It answers
  those two kinds while CMD runs, leaves any other prompt for a person (named on
  stderr) and exits with CMD's code; `$M allow` alone answers any open now.
  `$M allow --watch -- NOTIFY...` stays running and answers the moment a prompt opens
  (an AX window notification, no polling); NOTIFY gets the text of any other prompt.
  Run it at normal priority: as a launchd `Background` job it never saw the window (2026-11-19). A
  prompt left open hangs every process that waits on that permission. By hand:
  `$M click --app UserNotificationCenter Allow` (always real input there: macOS
  ignores accessibility presses on these prompts).
- **Privacy switches** in System Settings (Privacy & Security → Automation and
  the like) do not flip from an accessibility press: macOS guards them. Answer
  the permission prompt when it appears instead.
- **Accessibility lost** (after a reboot or a new interpreter: every `macpilot` action
  fails, Hammerspoon too). Never hand this to the user. `macpilot vnc` drives the Mac
  through its own Screen Sharing, which needs no Accessibility, so it can switch the
  grant back on in Privacy & Security. It is the way in for the locked screen too —
  any case where `macpilot` can read but refuses to press is a VNC case, not a reason to
  stop and report. Steps run in order on one connection, in
  desktop pixels (`shot` the whole desktop first, at shrink 4, to find them):
  ```bash
  PW="$(your-password-tool)" $M vnc --secret PW shot /tmp/d.png \
    && PW=... $M vnc --secret PW click 4100,2300 wait 500 type --secret PW key return
  ```
  Screen Sharing must be on (System Settings > General > Sharing). Its key events
  arrive only one by one with pauses; `type` already paces them.
- **A Mac nobody is watching.** Probe the lock before the first action, so it is
  never a surprise mid-task:
  ```bash
  locked() { ioreg -n Root -d1 -a | plutil -extract IOConsoleUsers.0.CGSSessionScreenIsLocked raw - 2>/dev/null || echo false; }
  locked   # true = input needs VNC; absent or false = unlocked
  ```
  - **Display asleep, unlocked.** `dump`, `click`, `type`, `shot` work. Real HID
    (`--front`, macOS password sheets) uses BetterDisplay `MacBookScreen` or `macpilot vnc`,
    never a physical-display wake. A `shot` of a sleeping-but-unlocked session still
    shows the windows.
  - **Locked.** Reads work, no press does; unlock over `macpilot vnc` (next bullet).
    A `shot` showing a desktop with no menu bar is the wallpaper, i.e. locked.
  - **While the work runs**, if the Mac itself must stay awake, hold `caffeinate -ims &`
    and kill that exact PID when done. These flags never wake or hold the display;
    they do not replace the BetterDisplay virtual display or VNC for GUI input.
- **Locked screen.** Apps keep running and `macpilot` still reads them (`dump` says
  so); mouse input and `shot` refuse, since the window has no frame. Unlock it
  through `macpilot vnc`, not through `loginwindow`: on macOS 27 the lock sheet has no
  window for AX to type into (`key --app loginwindow return` echoing to nothing,
  `type "Enter Password"` refused — 2026-11-26), while Screen Sharing keys reach
  it. Confirm the lock first so the password can never land in an app, and
  unlock on one connection — a fresh one starts from a dark screen:
  ```bash
  locked() { ioreg -n Root -d1 -a | plutil -extract IOConsoleUsers.0.CGSSessionScreenIsLocked raw - 2>/dev/null || echo false; }
  # the first key wakes the lock screen; the password field takes the keys after it
  [ "$(locked)" = true ] && PW="$(your-password-tool)" $M vnc --secret PW \
    key space wait 800 type --secret PW wait 400 key return wait 2500
  locked   # false means the desktop is usable again
  ```
  `macpilot vnc` says on stderr when the session is locked, because a `shot` taken
  then is the wallpaper, not the desktop — a desktop with no windows and no
  menu bar is that picture, never a broken Mac.
- **Permissions follow the responsible process**, not your terminal: a tmux
  server started by a LaunchAgent is charged to that agent's interpreter. Find
  who is blamed with `log show --process tccd` (`AUTHREQ_ATTRIBUTION` lines);
  start the runner with `responsibility_spawnattrs_setdisclaim(attr, 1)` so it is
  responsible for itself, and grant that binary.

## Plans: deterministic steps with a checkpoint

`$M plan FILE --app NAME` (a path or `-` for stdin) runs a JSON plan: steps are
pressed deterministically, each with the postcondition it must leave on screen,
and the whole plan is validated before the first press.

```json
{
  "goal": "Open General, then its About page",
  "steps": [
    { "click": "General", "post": [{ "window": "General" }] },
    { "click": "About",   "post": [{ "window": "About" }] }
  ],
  "success": [ { "window": "About" }, { "exists": "macOS" } ],
  "recovery": 1
}
```

- **Steps** are `{"click": label}` or `{"type": label, "text": "..."}`, plus
  `post`: what the window must show once the step has acted. There are no key
  steps: `return`, `space` or `cmd+delete` press whatever is default or focused,
  which no label check can see, so keys stay manual commands. A label resolves on a fresh read exactly like `click`/`type` do; `@N`
  refs are rejected (they go stale between reads), and a missing or ambiguous
  label fails the step instead of guessing.
- **Assertions** state only what a dump can observe: `{"window": "About"}`
  (the window's title contains it), `{"exists": "macOS"}` (a control label or
  the window's text contains it) or `{"absent": "..."}`. No shell, no callbacks.
- **The checkpoint.** After each press the window is re-read until it differs
  from the pre-press read, then `post` is polled for up to 1 s (an async update
  is not a mismatch). The first mismatch — a label no longer on screen, a ref the
  driver refuses as stale before pressing, or a failed `post` — stops the script;
  the Jev loop then replans the whole goal from the current window once
  (`"recovery": 0` or `1`, default 1; steps after the failed one are not re-run,
  and there is never a second recovery). A recovery that stops (risky label,
  BLOCKED, low confidence) is final.
- **The goal is checked independently.** After the last step (or a recovery), a
  fresh read must satisfy `success` on its own. A click's exit status, the
  steps' postconditions or a DONE never stand in for it.
- **Risky steps are refused, on what they resolve to.** A plan whose wording
  looks irreversible (delete, buy, sign out …) is rejected before the first read;
  at run time the control a label RESOLVES to is checked again ("All Data" can
  resolve to "Delete All Data"), and a generic OK/Continue/Confirm on a window
  whose text looks irreversible is refused too. Either stops the plan outright:
  nothing pressed, no recovery. There is no `--allow-risky` for plans — that
  stays a manual, human-chosen command.
- `--dry-run` resolves and validates every step against the current window and
  executes nothing (no press, no recovery); it fails if a step hits a safety stop.

The command prints one line per step, any recovery steps, and a final
`plan done:`/`plan failed:` line with the full result as JSON: per-step action
and verify timings, recovery count, the final window and each check.

## How it works

A small Swift driver, `lib/ax.swift`, does the Accessibility work. The Homebrew
install ships it prebuilt as `lib/macpilot-ax`; a source checkout builds it with
`swiftc` on first use (and again whenever the source changes) into `~/.cache/macpilot`. Each call is one short process that reads the window fresh, so
nothing is kept between calls; `@N` refs are checked against the label and role
the last `dump` saw. The Accessibility permission belongs to the app that runs
`macpilot` (the terminal or agent app); `setup` asks for it once.

`flow` supports two engines:
- **Vision+AX batch agent (`lib/agent.mjs`, default for any LLM):** takes 1–8 ordered
  actions per model turn (`click`, `drag`, `type`, `key`, `scroll`, `menu`,
  `zoom`, `look`, `done`, `blocked`), mixing AX/web `@N` refs with 0–1000 window
  coordinates. Works with any OpenAI-compatible endpoint (`--provider openai|gemini|deepseek|openrouter`,
  or `DECISION_URL` / `--url` for a gateway or Ollama) and native Anthropic Messages
  (`--provider anthropic`); always pass `--model` (or `MACPILOT_MODEL` / `DECISION_MODEL`).
  `--vision auto` (default) attaches a background window `shot` when the AX tree is
  empty or on `look`/`zoom`; `--vision always` attaches every round; `--vision never`
  runs text-only AX. Uses a persistent `macpilot-ax serve` pipe (`lib/daemon.mjs`) instead of
  spawning a driver per call, streams SSE tool-call deltas (`lib/stream.mjs`) to pipeline
  safe steps as each step closes (`--no-stream` disables), and runs a parallel structural
  surface watcher that aborts stale inference if the window drifts externally (`--no-watch`
  disables). Close-up `zoom` crops verify patch staleness before returning;
  clicks and scrolls run local pixel-diff checks; every step declares an `effect`
  cross-checked against local risk rules (the model can escalate risk, never clear it).
- **Jev single-step choice (`lib/jev.mjs`, default when `TYPESAFE_API_KEY`/`TYPESAFE_URL`
  is set without LLM flags, or `--engine jev`):** asks TypeSafe's Jev (~0.3 s) for one
  operation and target among observed refs only.

`plan` (`lib/plan.mjs`) is the hybrid on top of both: the plan's steps are
pressed deterministically and each is verified against what the window actually
shows; only a mismatch hands control to the Jev loop, and the goal is accepted
only on the plan's own assertions against a fresh read.
