# macpilot

Drive macOS apps from an AI agent or a script, through the accessibility API —
in the background: no cursor, no stolen focus.

```console
$ macpilot dump --app "System Settings" | head -4
System Settings — "General"
@1 [Button] "User, Apple Account"
@2 [Button] "Software Update Available"
@3 [Button] "Add AppleCare Coverage,  "
$ macpilot click --app "System Settings" General
clicked Button "General"
$ macpilot flow --app "System Settings" "Open the About page"
 1 anthropic  520ms  click @36 "About" (streamed)
 2 anthropic  380ms  done
done: 1 action(s) in 1.1s — {"app":"System Settings","window":"About"} (verify independently)
```

## What it does

- **Everything in the background.** Read a window, click (left, right, double),
  drag, scroll, type, press keys and shortcuts, choose menus, screenshot one
  window: your pointer, keyboard focus and front app never move, so you keep
  working while an agent drives another window. `test/background.sh` checks each
  gesture against a covered Chrome window; `test/web.sh` checks the web path (page JavaScript).
- **Any app.** Native AppKit apps take accessibility presses; Electron and
  Chromium apps (TradingView, Lark, VS Code, Discord, Chrome) get stamped SkyLight
  events, the recipe of
  [open-computer-use](https://github.com/iFurySt/open-computer-use) (MIT);
  canvases such as charts take window-local points (`click --at`, `drag`) checked
  with `shot`. It replaces screenshot-and-click computer use on a Mac.
- **Fast.** A read is 70–110 ms, a click about 150 ms and a drag about 300 ms end
  to end, so an agent chains a whole task with its checks into one shell call.
- **Refuses instead of guessing**: an `@N` whose slot now holds another control,
  a label that matches twice, a field the command would not act on.
- **Script-friendly**: `dump --json`, `wait TEXT [--gone]`, `--wait 0` to refuse a
  missing label at once, messages on stderr and exit codes to branch on (3 not
  there, 4 timed out, 5 busy) with a `retry:` line saying whether running it again
  is safe. Each agent session keeps its own `@N` refs and actions on one app take
  turns, so several agents can drive one app.
- **Runs without an agent**: `flow "GOAL"` runs either
  [TypeSafe Jev](https://typesafe.ai) (~0.3 s single-step choice) or the built-in
  multi-step **Vision+AX batch agent** (`lib/agent.mjs`) against any LLM
  (Anthropic/Claude, Gemini, DeepSeek, OpenAI, OpenRouter, Ollama, or any
  OpenAI-compatible gateway via `DECISION_URL` + `--model`), with 1–8 step
  batches, close-up `zoom` crops, local pixel-diff verification, and an
  asymmetric effect risk gate; `plan FILE` runs deterministic steps with checked
  postconditions and one bounded recovery.

A routine Settings flow takes 2–4 s.

## Requirements

- macOS with Node 22+ (Homebrew install ships a prebuilt `macpilot-ax` binary; building from source needs Xcode / `xcode-select --install`).
- For `flow` only: **any LLM** via API key, gateway URL, or local Ollama (or `TYPESAFE_API_KEY` for Jev). Manual commands (`dump`, `click`, `type`, `shot`, `js`, …) need no API key.

```bash
brew install akleizor/tap/macpilot && macpilot setup
```

Or from source:

```bash
git clone https://github.com/akleizor/macpilot && cd macpilot
./bin/macpilot setup
```

`setup` builds the driver (if from source) and asks macOS for the Accessibility permission, the one
grant any tool that presses other apps' controls needs. It opens that settings page
for the app you run `macpilot` from (your terminal or agent app) and continues once
you switch it on.

## Using `macpilot flow` with any model

`macpilot flow` runs as its own lightweight inner agent subprocess directly over HTTP (zero SDK dependencies, zero hardcoded model IDs). Because it reads `MACPILOT_FLOW_*` environment variables, you can pair a high-effort outer agent (e.g. Claude Code) with a fast, low-effort inner model for GUI execution:

```bash
# 1. Direct provider (anthropic | gemini | deepseek | openai | openrouter)
export MACPILOT_FLOW_PROVIDER=gemini
export MACPILOT_FLOW_MODEL=<your-fast-model-id>
export GEMINI_API_KEY=<key>          # or MACPILOT_FLOW_API_KEY
macpilot flow --app "System Settings" "Open About"

# 2. Corporate / custom gateway (OpenAI /v1 or Anthropic /v1/messages)
export MACPILOT_FLOW_URL="https://gateway.example/v1"
export MACPILOT_FLOW_MODEL=<model-id>
export MACPILOT_FLOW_API_KEY=<token>
macpilot flow --app Lark "Mute notifications for 1 hour"

# 3. Local Ollama (no API key required)
macpilot flow --app Notes --url http://127.0.0.1:11434/v1 --model <local-model> "Create a note"

# 4. Per-call override + local secrets (value never leaves the Mac)
macpilot flow --app "MyApp" --provider anthropic --model <model-id> --effort low \
  --secret pw=APP_PW "Sign in"
```

Run `macpilot flow --help` for every flag (`--effort`, `--vision`, `--value`, `--secret`, `--dry-run`, `--allow-risky`). Effort defaults to `low` and auto-escalates one notch when recovering from a repair, stuck surface, or close-up `zoom`.

## Use with an agent

`SKILL.md` is an agent skill: point Claude Code, Codex or any agent that reads
skills at it, and it learns the commands, the targeting rules, and when to chain
1–2 deterministic shell steps vs delegating multi-step/visual UI work to `macpilot flow`.

## Commands

| Command | Does |
|---|---|
| `dump` | Controls as `@N` refs, then the window's text |
| `click` · `type` · `key` · `menu` | Press a control, set a field, send keys, choose a menu item |
| `open` · `apps` | Launch in the background · list apps with a window |
| `flow` | Autonomous Vision+AX batch agent against any LLM (or Jev); run `macpilot flow --help` |
| `plan` | A JSON plan: deterministic steps, checked postconditions, one bounded recovery |
| `setup` | Build the driver, get Accessibility permission, and check `flow` model config |

Details, targeting rules and the password-dialog recipe are in
[SKILL.md](SKILL.md).

## How it works

A single Swift binary (`lib/ax.swift`, prebuilt in the Homebrew bottle) reads each window's
controls through the macOS Accessibility API, captures native ImageIO JPEG frames, and
sends background presses; the Node side shapes requests and answers. There is no background
app or menu-bar icon.

`flow` launches a persistent per-run `macpilot-ax serve` daemon (`lib/daemon.mjs`) with an AX
element cache (~35 ms cached acts) and native `AXObserver` push notifications. The built-in
Vision+AX agent (`lib/agent.mjs`) streams 1–8 step batches over SSE (supporting live `label`
targets across newly opened dialogs, atomic multi-field `fill`, close-up Retina `zoom`,
prompt caching, AX delta diffs, and mid-batch modal interruption), while keeping `--value` /
`--secret` text strictly local. TypeSafe Jev (`lib/jev.mjs`) remains available via
`TYPESAFE_API_KEY` or `--engine jev`.

`plan` (`lib/plan.mjs`) is the hybrid on top of both: the plan's steps are
pressed deterministically and each is verified against what the window actually
shows; only a mismatch hands control to the Jev loop, and the goal is accepted
only on the plan's own assertions against a fresh read — never on a click's
exit status or a DONE.

## Limits

- Apps with no accessibility tree (games, canvases, some Electron windows) have
  nothing to press: those need screen-driven computer use.
- Privacy switches in System Settings cannot be flipped programmatically; macOS
  guards them. Answer the permission prompt instead.
- Toggling a switch inside a virtual machine or over a remote session can be
  slower to settle than the 2–4 s a flow budgets for.

## License

Apache-2.0 (see [LICENSE](LICENSE)).
