// macpilot: macOS apps through the Accessibility API, via a small Swift driver
// (lib/ax.swift, built on first use). `flow` is the driver for the Jev decision loop
// (lib/jev.mjs); dump, click, type, key, menu, apps and open are the manual commands.
// Actions are AX presses, value sets and app-targeted key events, so the pointer,
// keyboard focus and front app never move.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, rmSync, statSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// Commands load only the modules they use: manual dump/click/type/key/apps skip parsing
// the flow agent, plan, web, vnc, daemon and image code.
const loaded = {};
const lazy = (name, spec) => (loaded[name] ??= import(spec));
const libAgent = () => lazy("agent", "./agent.mjs");
const libJev = () => lazy("jev", "./jev.mjs");
const libPlan = () => lazy("plan", "./plan.mjs");
const libWeb = () => lazy("web", "./web.mjs");
const libImage = () => lazy("image", "./image.mjs");
const libVnc = () => lazy("vnc", "./vnc.mjs");
const libDaemon = () => lazy("daemon", "./daemon.mjs");
let webLib = null;
const loadWeb = async () => (webLib ||= await libWeb());

const SRC = join(dirname(fileURLToPath(import.meta.url)), "ax.swift");
const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "macpilot");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); // a blocking sleep

// driver: the Homebrew install ships macpilot-ax prebuilt beside ax.swift (endpoint security kills
// binaries compiled at runtime in a user cache); a source checkout builds it once per source version.
function driver() {
  const prebuilt = join(dirname(SRC), "macpilot-ax");
  if (existsSync(prebuilt)) return prebuilt;
  const hash = createHash("sha256").update(readFileSync(SRC)).digest("hex").slice(0, 12);
  const bin = join(CACHE, `macpilot-ax-${hash}`);
  if (existsSync(bin)) return bin;
  mkdirSync(CACHE, { recursive: true });
  const r = spawnSync("swiftc", ["-O", SRC, "-o", bin + ".tmp"], { encoding: "utf8" });
  if (r.error || r.status !== 0)
    throw new Error(`building the driver needs Swift (xcode-select --install): ${(r.stderr || r.error?.message || "").trim().slice(0, 300)}`);
  renameSync(bin + ".tmp", bin);
  return bin;
}

// Exit codes: 0 done, 1 error, 2 usage, 3 not there (app, window, control, or a stale @N),
// 4 `wait` timed out, 5 busy (another agent's action). Messages go to stderr, results to stdout.
// 2-5 mean nothing was done, so a retry is safe; after 1 the action may have landed.
const NOT_THERE = /^(nothing matches|no running app|.* has no window|no window titled|.* no longer names|stale ref|no @\d+ in the last dump|nothing on the page matches)/;
const failure = (msg, code) => Object.assign(new Error(msg), { code: code ?? (NOT_THERE.test(msg) ? 3 : 1) });
let WAIT_MS = 3000; // --wait SECONDS on click/type/scroll; 0 refuses at once

// lease: actions on one app take turns across processes (agent-desktop's interaction lease),
// so two agents never interleave a click and a type in the same window. Reads never wait.
// A lease older than 30 s is a killed holder's and is taken over; waiting over 8 s exits 5.
const ACTIONS = new Set(["click", "type", "act", "key", "menu", "drag", "scroll"]);
const held = new Set();
// The lease is the app's pid, so "Finder", "com.apple.finder" and its pid share one; FRONT is
// the screen's one front, which --front and --keys take before the app's lease.
const FRONT = "\0front";
function appKey(app) {
  if (app === FRONT || /^\d+$/.test(app)) return app;
  const r = spawnSync(driver(), ["pid", app], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0) throw failure((r.stdout || r.stderr || "").trim() || `no running app named ${app}`);
  return r.stdout.trim();
}
const leaseDir = (key) => join(CACHE, `lease-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`);
function tryAcquireLeaseDir(dir, label, t0) {
  try { mkdirSync(dir); return true; } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try { if (Date.now() - statSync(dir).mtimeMs > 30000) { rmSync(dir, { recursive: true, force: true }); return false; } } catch {}
    if (Date.now() - t0 > 8000) throw failure(`${label} is busy: another agent's action has held it for over 8 s`, 5);
    return false;
  }
}
function lease(app, fn) {
  const key = appKey(app);
  if (held.has(key)) return fn();
  mkdirSync(CACHE, { recursive: true });
  const dir = leaseDir(key), label = app === FRONT ? "the front of the screen" : app;
  for (const t0 = Date.now(); !tryAcquireLeaseDir(dir, label, t0); ) pause(50);
  held.add(key);
  try { return fn(); } finally { held.delete(key); rmSync(dir, { recursive: true, force: true }); }
}
async function leaseAsync(key, label, fn) {
  if (held.has(key)) return await fn();
  mkdirSync(CACHE, { recursive: true });
  const dir = leaseDir(key);
  for (const t0 = Date.now(); !tryAcquireLeaseDir(dir, label, t0); ) await sleep(50);
  held.add(key);
  try { return await fn(); } finally { held.delete(key); rmSync(dir, { recursive: true, force: true }); }
}

// ax runs one driver call; text goes on stdin, never on a command line.
function ax(args, input = "") {
  if (!ACTIONS.has(args[0]) || !args[1]) return axOnce(args, input);
  const act = () => lease(args[1], () => axOnce(args, input));
  return args.includes("--front") || args.includes("--keys") ? lease(FRONT, act) : act();
}
function axOnce(args, input) {
  if (args[1]) aimAtOwn(args[1]);
  // a control looked up by label may not be there yet (a window still opening, a pane
  // loading): look again for up to WAIT_MS before giving up
  for (const t0 = Date.now(); ;) {
    // a new driver binary's first ocr loads Vision's text model, about 20 s; later runs take about 0.3 s
    const r = spawnSync(driver(), args, { input, encoding: "utf8", timeout: args[0] === "ocr" ? 60000 : 20000 });
    const out = (r.stdout || "").trim();
    if (r.error) throw new Error(`driver: ${r.error.message}`);
    if (r.status === 0) return out;
    const msg = out || (r.stderr || "").trim() || `driver exited ${r.status}`;
    if (!/^nothing matches/.test(msg) || Date.now() - t0 >= WAIT_MS) throw failure(msg);
    pause(200);
  }
}

// the last dump per app, window and agent session, so a later "@N" is checked against what
// this caller's own dump named: two agents on one app never read each other's numbering
const SESSION = process.env.MACPILOT_SESSION || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_SESSION_ID || "";
const lastFile = (app) => join(CACHE, `last-${createHash("sha256")
  .update([app, process.env.MACPILOT_WINDOW_TITLE || "", SESSION].join("\0")).digest("hex").slice(0, 12)}.json`);
function was(app, spec) {
  const n = spec.match(/^@(\d+)$/)?.[1];
  if (!n) return [];
  let items = [];
  try { items = JSON.parse(readFileSync(lastFile(app), "utf8")); } catch {}
  const it = items[+n - 1];
  if (!it) throw failure(`no ${spec} in the last dump; run macpilot dump`);
  return ["--was", it.label, it.role];
}

const dump = (app) => JSON.parse(ax(["dump", app]));

const USAGE = `usage: macpilot <command> --app NAME ...  (macpilot setup checks the install)
  flow "GOAL"            autonomous loop (Vision+AX batch agent for any LLM, or Jev; see: macpilot flow --help)
                         [--provider anthropic|gemini|deepseek|openai|openrouter] [--model MODEL] [--url BASE_URL]
                         [--effort low|medium|high|none] [--vision auto|always|never] [--engine agent|jev]
                         [--until TEXT] [--strict-values] [--no-stream] [--no-watch]
                         [--value NAME=TEXT] [--secret NAME=ENVVAR] [--steps N] [--dry-run] [--allow-risky]
  plan FILE --app NAME   a JSON plan of deterministic steps, each with an observable
                         postcondition; on a mismatch one bounded recovery replans the
                         goal through flow, and the goal is accepted only on the plan's
                         own assertions — never on a click's exit or a DONE  [--dry-run]
                         steps are click/type only; a risky resolved control stops it
  dump                   controls as @N refs, then the window's text and the app's other windows  [--json]
  wait TEXT              until a control, the window title or its text shows TEXT  [--gone] [--timeout S, default 30]
                         --window TITLE on any command: that window instead of the focused one
  click <@N|label>       press a control, or select a row (Chromium/Electron: a background click)
  click --at X,Y         click a window-local point (canvases such as charts and maps)
                         --right / --double / --mods cmd+shift on any click
  drag --at X,Y --to X,Y drag between window-local points  [--mods shift]
  scroll <up|down|left|right> [@N|label]   scroll the control, --at X,Y, or the window centre  [--lines N]
  shot FILE.png          screenshot the window, even covered or on another Desktop (needs Screen Recording)
  ocr                    the window's text as "X,Y<tab>line" (window-local points, for click --at), read
                         on-device; for apps whose dump is empty (WeChat 4.x). Includes popups over the window
  record FILE.mov        video of the window, even covered, in the background  [--seconds N, default 30]
  type <@N|label> TEXT   set a field (--secret ENVVAR reads it from the environment; --keys types real keystrokes)
                         click/type/scroll look for a missing label for 3 s; --wait S changes that, --wait 0 refuses at once
  key <combo>            e.g. return, escape, tab, cmd+a, cmd+shift+n
  --front on click/type/key: bring the app forward, send real HID input, hand the front back
                         (macOS password boxes, controls missing from dump; only when nobody is using the Mac)
                         type --front --submit presses Return in the same front session
  menu "File > New"      choose a menu-bar item
  open                   launch the app in the background
  apps                   apps with a window (find a dialog's owner, e.g. SecurityAgent)
  allow [--for NAME] [-- CMD...]  run CMD and answer the removable-volume / local-network prompts it raises
  allow --watch [-- NOTIFY...]    stay running; answer those prompts the moment one opens, run NOTIFY TEXT for any other
                         (no CMD: answer any open now); other prompts are left and named on stderr; exits with CMD's code

browsers (Chrome, Edge, Brave, Safari; JavaScript as an argument or on stdin, the result printed):
  js [--url PART]        run JavaScript in the front tab, or the first tab whose URL contains PART;
                         the user's own signed-in profile, any tab, in the background
  tab URL                open URL in the agent's own window (made once, behind the user's; later
                         calls change its page, so nothing on screen moves);
                         every command then aims there, the user's windows untouched
  tabs                   every tab's title and URL (* the agent's window)

screen sharing (real input when Accessibility is gone, e.g. after a reboot; needs Screen Sharing on):
  vnc --secret ENVVAR STEP...   one connection, steps in order, in desktop pixels:
                         click X,Y | dclick X,Y | rclick X,Y | scroll X,Y N | key COMBO | type TEXT | type --secret ENV
                         | wait MS | shot FILE [--region x,y,w,h] [--shrink N, default 4 for the whole desktop]
                         --secret names the env var holding the Mac login password; --user (default $USER), --host (default this Mac's address)

macpilot setup            build the driver and get the Accessibility permission
exit codes: 0 done, 1 error, 2 usage, 3 not there (app, window, control, stale @N), 4 wait timed out,
5 busy (another agent is acting on the app; actions on one app take turns); 2-5 did nothing, safe to retry;
messages on stderr. MACPILOT_SESSION (default: the agent's session id) keeps each agent's @N refs apart.`;

// js runs JavaScript in a browser tab through AppleScript: no extension, no CDP and no window
// focus. Chromium browsers (Chrome, Edge, Brave) and Safari; Firefox has no such scripting.
// The agent works in its own window of the user's browser (same profile and sign-ins), made by
// `tab`: commands aim there unless --url picks a tab, so the user's own windows stay untouched.
const JXA = `ObjC.import("Foundation"); ObjC.import("AppKit");
function run(argv) {
  const [app, mode, url, mine] = argv, b = Application(app), safari = b.id() === "com.apple.Safari";
  const wins = b.windows(), own = wins.find((w) => String(w.id()) === mine);
  const tabs = wins.flatMap((w) => (w.tabs() || []).map((t) => [w, t])); // Safari lists tabless windows (closing, settings)
  const title = (t) => safari ? t.name() : t.title();
  const active = (w) => safari ? w.currentTab : w.activeTab;
  if (mode === "tabs") return tabs.map(([w, t], i) => (i + 1) + (w === own ? " *" : "  ") + " " + title(t) + "  " + t.url()).join("\\n");
  if (mode === "bounds") { if (!own) return ""; const r = own.bounds(); return [r.x, r.y, r.width, r.height].join(","); }
  if (mode === "home") { // fully on the primary screen, still behind: captures show the whole page
    // a new window comes up as the browser's front window: give that place back to the user's
    const mineFirst = String(b.windows[0].id()) === mine, theirs = b.windows().find((x) => String(x.id()) !== mine && x.visible());
    if (mineFirst && theirs) theirs.index = 1;
    const f = $.NSScreen.screens.objectAtIndex(0).visibleFrame, h = $.NSScreen.screens.objectAtIndex(0).frame.size.height, r = own.bounds();
    own.bounds = { x: f.origin.x, y: h - f.origin.y - f.size.height, width: r.width, height: r.height };
    return "";
  }
  if (mode === "open") {
    const had = new Set(wins.map((w) => w.id())); // the browser may open its own start window too
    const main = $.NSScreen.screens.objectAtIndex(0), f = main.visibleFrame, h = main.frame.size.height; // the primary screen, as uncovered() in ax.swift
    // made parked in the bottom-right corner, all but 80x80 of it off screen: the moment the
    // browser brings it forward shows only there, and the corner on screen lets it be pinned awake
    const corner = { x: f.origin.x + f.size.width - 80, y: h - f.origin.y - 80, width: 1280, height: 900 };
    if (safari) b.Document({ url }).make(); else b.Window({ bounds: corner }).make();
    const w = b.windows().find((x) => !had.has(x.id())) || b.windows[0];
    w.bounds = corner;
    if (!safari) w.activeTab.url = url;
    return String(w.id());
  }
  const code = $.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, $.NSUTF8StringEncoding).js;
  const hit = url && tabs.find(([, t]) => (t.url() || "").includes(url));
  if (url && !hit) throw new Error("no tab whose URL contains " + url);
  const tab = hit ? hit[1] : active(own || b.windows[0]);
  const r = safari ? b.doJavaScript(code, { in: tab }) : b.execute(tab, { javascript: code });
  return r === undefined || r === null ? "" : String(r);
}`;
const ownFile = (app) => join(CACHE, `own-${createHash("sha256").update(app).digest("hex").slice(0, 12)}`);
const ownId = (app) => { try { return readFileSync(ownFile(app), "utf8").trim(); } catch { return ""; } };
function osa(app, mode, url, code = "", via = []) {
  const r = spawnSync(via.length ? via[0] : "osascript", [...via.slice(1), ...(via.length ? ["/usr/bin/osascript"] : []), "-l", "JavaScript", "-e", JXA, app, mode, url || "", ownId(app)],
    { input: code, encoding: "utf8", timeout: 30000 });
  // AppleScript waits without end on an Automation prompt ("X wants access to control Y")
  if (r.error?.code === "ETIMEDOUT") {
    let prompt = "";
    try { prompt = ax(["dump", "UserNotificationCenter"]).match(/^text: (.*wants access to control.*)$/m)?.[1] || ""; } catch {}
    throw new Error(prompt ? `macOS is asking: ${prompt} Answer it: macpilot click --app UserNotificationCenter Allow`
      : `${app} did not answer AppleScript in 30 s`);
  }
  const err = (r.stderr || "").trim();
  if (/turned off|applescript-javascript|Allow JavaScript from Apple Events/i.test(err))
    throw new Error(`${app} blocks JavaScript from AppleScript, so use dump, click and type. It is faster with ` +
      (/safari/i.test(app) ? "Safari > Settings > Advanced > Show features for web developers, then Develop > Allow JavaScript from Apple Events"
        : /\bdia\b/i.test(app) ? "Dia started with --enable-applescript-javascript"
        : "View > Developer > Allow JavaScript from Apple Events") + " turned on");
  if (/-1743|not allowed to send Apple events/i.test(err))
    throw new Error(`macOS has not let this terminal control ${app}: allow it in System Settings > Privacy & Security > Automation`);
  if (/-1719|-1728/.test(err)) throw new Error(`${app} has no window open`);
  if (r.status !== 0) throw new Error(err.replace(/^.*execution error: /, "") || `osascript exited ${r.status}`);
  return r.stdout.replace(/\n$/, "");
}
// a hidden browser (cmd+H) throttles every page, and one that starts loading hidden can stall
let awoken;
const wake = (app, again = false) => { if (again || !awoken) { awoken = true; try { ax(["awake", app]); } catch {} } };
function js(app, url, list, code = "") {
  if (/firefox/i.test(app)) throw new Error("Firefox cannot run JavaScript from AppleScript; use dump, click and type");
  wake(app);
  return osa(app, list ? "tabs" : "run", url, code);
}
// tab opens URL in the agent's own window, making that window the first time; the browser
// brings a new window or tab forward, so it runs behind the driver, which hands the front back
function tab(app, url) {
  wake(app);
  // once the window exists, its tab changes page through JavaScript: nothing on screen moves.
  // Only the first call makes a window, which the browser brings forward for a moment.
  if (ownId(app) && osa(app, "bounds", "")) osa(app, "run", "", `${MARK} location.href = ${JSON.stringify(url)}; ""`);
  else {
    writeFileSync(ownFile(app), osa(app, "open", url, "", [driver(), "behind"]));
    // pin it awake while its corner shows, then move it whole onto the screen behind the user's
    // windows: macOS captures only the on-screen part of a window, so shot and record need it there
    process.env.MACPILOT_WINDOW = osa(app, "bounds", "");
    try { wake(app, true); osa(app, "home", ""); } finally { delete process.env.MACPILOT_WINDOW; } // wake again: pins the new window
  }
  settle(app, "", true);
}
// MARK tags the page before an action; settle then waits for whatever the action started: a
// new page (the tag is gone) until it has content, and either way until the page holds still.
// A page still "loading" over a slow network often has its controls already; lookups by
// label retry on their own (webTarget), so this only has to get past blank pages and shells.
const MARK = "window.__mp = 1; addEventListener('beforeunload', () => { window.__mp = 2; });";
function settle(app, url, nav = false) {
  const t0 = Date.now();
  let counts = [], ready = 0;
  while (Date.now() - t0 < 15000 && (!ready || Date.now() - ready < 3000)) {
    const r = js(app, url, false, "(window.__mp === 1 ? 'same' : window.__mp ? 'leaving' : location.href.startsWith('about:blank') ? 'blank' : document.readyState) + ' ' + document.querySelectorAll('*').length");
    const [state, n] = (r || "loading 0").split(" ");
    // a navigation starts a beat after the call: until then the old page answers "same"
    const settled = state === "complete" || (state === "same" && (!nav || Date.now() - t0 > 2000)) || (state !== "same" && state !== "leaving" && state !== "blank" && +n >= 100);
    if (settled) {
      ready ||= Date.now();
      counts = [...counts, +n].slice(-3); // lazy lists and carousels never stop, so "still" is within 1%
      if (counts.length === 3 && Math.max(...counts) - Math.min(...counts) <= Math.max(...counts) / 100) return;
    } else counts = [];
    pause(100);
  }
}
// in the agent's window, gestures, shot and record aim there too (MACPILOT_WINDOW: its frame)
let ownBounds;
function aimAtOwn(app) {
  if (ownBounds !== undefined || !BROWSER.test(app) || !ownId(app)) return;
  try { ownBounds = osa(app, "bounds", ""); } catch { ownBounds = ""; }
  if (ownBounds) process.env.MACPILOT_WINDOW = ownBounds;
}

// whole words of a browser's name or bundle id: a bare substring took Obsidian for Dia and
// Archive Utility for Arc, and their dumps then waited 30 s on JavaScript that never came
const BROWSER = /\b(chrome|chromium|edge(mac)?|brave|safari|vivaldi|opera|arc|dia)\b|^company\.thebrowser\.browser$/i;
// webRead reads the tab through JavaScript, or returns null when the browser blocks that,
// so the Accessibility path serves instead: a browser with the setting off still works, slower.
function webRead(app, url) {
  if (!BROWSER.test(app)) return null;
  wake(app); // a covered Chromium window loads pages slowly
  try { // a tab between pages answers JavaScript with nothing: wait for the new page, up to 30 s
    for (let i = 0; i < 300; i++) { const r = js(app, url, false, webLib.READ); if (r) return JSON.parse(r); pause(100); }
    throw new Error("the page did not load in 30 s");
  }
  // -1708: the name only looked like a browser ("Archive Utility" holds "arc"); read it as an app
  catch (e) { if (/blocks JavaScript|cannot run JavaScript|-1708/.test(e.message)) return null; throw e; }
}
function webDo(app, url, op, it, text = "") {
  return op === "SHOW" || op === "LOCATE" ? webDoOnce(app, url, op, it, text) : lease(app, () => webDoOnce(app, url, op, it, text));
}
function webDoOnce(app, url, op, it, text) {
  const r = js(app, url, false, MARK + webLib.act(op, it?.ref, it?.label, text));
  if (r === "stale") throw new Error(`stale ref ${it.ref}: "${it.label}" is gone or changed; run macpilot dump`);
  if (op === "CLICK" || op === "PRESS_ENTER" || op === "TYPE_TEXT") settle(app, url);
  return r.replace(/, leaving .*$/, "");
}
const webLast = (app) => { try { const d = JSON.parse(readFileSync(lastFile(app), "utf8")); return d.web ? d.items : null; } catch { return null; } };
// webTarget resolves @N against the last web dump, and a label against a fresh read
function webTarget(app, url, spec, kind) {
  const last = /^@\d+$/.test(spec) && webLast(app);
  if (last) return webLib.find(last, spec, kind);
  if (!webRead(app, url)) return null; // JavaScript is blocked: the Accessibility path serves
  const search = () => js(app, url, false, webLib.search(spec.replace(/^@/, ""), kind || ""));
  let r = search();
  // pages add controls late: wait 8 s, or up to 30 s while the page is still loading (slow networks)
  const loading = () => js(app, url, false, "document.readyState") !== "complete";
  const patience = WAIT_MS === 3000 ? 8000 : WAIT_MS; // pages add controls later than apps do
  for (const t0 = Date.now(); r === "none" && (Date.now() - t0 < patience || (WAIT_MS === 3000 && Date.now() - t0 < 30000 && loading())); ) {
    pause(200); r = search();
  }
  if (r === "none") throw failure(`nothing on the page matches ${spec}; run macpilot dump`);
  if (r.startsWith("many")) throw new Error(`${spec} matches ${r.slice(5)} controls; use an @N from macpilot dump`);
  return JSON.parse(r);
}
const webObs = (d, app) => ({ items: d.items, context: d.context, where: { app, window: d.title, url: d.url },
  sig: JSON.stringify([d.url, d.title, d.items.map((it) => [it.ref, it.label, it.value, it.state]), d.context]) });

function flag(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (i + 1 >= args.length) throw new Error(`${name} needs a value`);
  return args.splice(i, 2)[1];
}

// ensureRunning launches the app in the background; the driver hands the front straight back
// if the app takes it when its first window opens.
async function ensureRunning(app, call = (a) => Promise.resolve(ax(a))) {
  // launch also reopens a running app whose windows are all closed (Music, Notes)
  if (await call(["running", app]) === "up") return;
  if (await call(["launch", app]) !== "up") throw new Error(`${app} did not start`);
  // running is not ready: wait (5 s at most) for a window with controls to read
  for (let i = 0; i < 25; i++) { try { if (JSON.parse(await call(["dump", app])).items?.length) return; } catch {} await sleep(200); }
}

// otherWays names what an app offers besides its window, for when AX reads nothing: an
// AppleScript dictionary, URL schemes, and command-line tools inside its bundle
function otherWays(app) {
  const r = spawnSync(driver(), ["path", app], { encoding: "utf8", timeout: 5000 });
  const path = (r.stdout || "").trim();
  if (r.status !== 0 || !path) return "";
  const ways = [];
  if (spawnSync("sdef", [path], { stdio: "ignore", timeout: 5000 }).status === 0) ways.push(`AppleScript (sdef "${path}")`);
  try {
    const info = JSON.parse(spawnSync("plutil", ["-convert", "json", "-o", "-", join(path, "Contents/Info.plist")], { encoding: "utf8" }).stdout);
    const schemes = (info.CFBundleURLTypes || []).flatMap((t) => t.CFBundleURLSchemes || []).filter((x) => !/^(https?|file)$/i.test(x));
    if (schemes.length) ways.push(`URL schemes ${schemes.slice(0, 4).map((x) => x + "://").join(" ")}`);
  } catch {}
  const tools = ["Contents/Helpers", "Contents/Resources/bin", "Contents/SharedSupport/bin"].flatMap((d) => {
    try { return readdirSync(join(path, d), { withFileTypes: true }).filter((f) => f.isFile() && (statSync(join(path, d, f.name)).mode & 0o111)).map((f) => join(path, d, f.name)); }
    catch { return []; }
  });
  if (tools.length) ways.push(`command-line tools ${tools.slice(0, 3).join(" ")}`);
  return ways.length ? `other ways in: ${ways.join("; ")}` : "";
}

let APP = ""; // the --app of this call, for the hint on a failure
async function manual(cmd, args) {
  if (cmd === "apps") return console.log(ax(["apps"]));
  const app = flag(args, "--app");
  if (!app) throw failure("--app NAME is required (exact app name, bundle id or pid; `macpilot apps` lists them)", 2);
  APP = app;
  const wait = flag(args, "--wait");
  if (wait !== undefined) { if (!/^\d+(\.\d+)?$/.test(wait)) throw failure("--wait takes seconds", 2); WAIT_MS = +wait * 1000; }
  const win = flag(args, "--window");
  if (win) process.env.MACPILOT_WINDOW_TITLE = win; // the driver picks that window (exact title, else unique substring)
  const url = flag(args, "--url");
  if (BROWSER.test(app)) await loadWeb();
  if (cmd === "tab" && args[0]) { tab(app, args[0]); return console.log(`opened ${args[0]} in the agent's window of ${app}`); }
  if (cmd === "tabs") return console.log(js(app, "", true));
  if (cmd === "js") {
    const code = args.length ? args.join(" ") : readFileSync(0, "utf8");
    if (!code.trim()) throw new Error("js needs JavaScript as an argument or on stdin");
    return console.log(js(app, url, false, code));
  }
  if (cmd === "open") return ensureRunning(app).then(() => console.log(`${app} running`));
  const json = args.includes("--json") && args.splice(args.indexOf("--json"), 1).length > 0;
  if (cmd === "wait" && args.length) return waitFor(app, url, args);
  if (cmd === "dump" && !args.includes("--ax")) {
    const w = webRead(app, url);
    if (w && json) { writeFileSync(lastFile(app), JSON.stringify({ web: true, items: w.items })); return console.log(JSON.stringify(w)); }
    if (w) {
      writeFileSync(lastFile(app), JSON.stringify({ web: true, items: w.items }));
      console.log(`${app} — "${w.title}" ${w.url} (scroll ${w.scroll.y}/${w.scroll.max})`);
      for (const it of w.items)
        console.log(`@${it.ref} [${it.role}] "${it.label}"` + (it.value ? ` = "${it.value}"` : "") + (it.state ? ` (${it.state})` : "") + (it.selected ? " (selected)" : "") + ` ${it.x},${it.y}`);
      if (w.context.length) console.log("text: " + w.context.join(" | "));
      return;
    }
  }
  if (cmd === "dump") {
    const d = dump(app);
    writeFileSync(lastFile(app), JSON.stringify(d.items));
    if (json) return console.log(JSON.stringify(d));
    console.log(`${d.app} — "${d.window}"` + (d.locked ? " (screen locked: reads work, mouse input and shot do not)" : ""));
    for (const it of d.items)
      console.log(`@${it.ref} [${it.role}] "${it.label}"` + (it.value ? ` = "${it.value}"` : "") + (it.state ? ` (${it.state})` : "") + (it.selected ? " (selected)" : ""));
    if (d.context.length) console.log("text: " + d.context.join(" | "));
    if (!d.items.length && !d.context.length) {
      console.log("(no accessibility tree: read the window with `macpilot ocr`, act with --front; an Electron app's tree can come late: dump again)");
      const ways = otherWays(app);
      if (ways) console.log(ways);
    }
    if (d.others) console.log("other windows (dump --window TITLE): " + d.others.map((t) => JSON.stringify(t)).join(", "));
    return;
  }
  if (cmd === "shot" && args[0]) return console.log(ax(["shot", app, args[0]]));
  if (cmd === "ocr") return console.log(ax(["ocr", app]));
  if (cmd === "record" && args[0]) { // one window, even covered; returns at once and records in the background
    const secs = flag(args, "--seconds") || "30";
    if (!/^\d+(\.\d+)?$/.test(secs)) throw new Error("--seconds takes a number");
    spawn(driver(), ["record", app, args[0], secs], { detached: true, stdio: "ignore" }).unref();
    return console.log(`recording ${app}'s window for ${secs} s to ${args[0]}`);
  }
  const at = flag(args, "--at"), to = flag(args, "--to"), lines = flag(args, "--lines"), mods = flag(args, "--mods");
  const how = ["--right", "--double", "--front", "--submit"].filter((f) => args.includes(f) && args.splice(args.indexOf(f), 1));
  // macOS ignores accessibility presses on its privacy prompts ("would like to access…"): only real input answers them
  if (/UserNotificationCenter/i.test(app) && !how.includes("--front")) how.push("--front");
  const where = [...(at ? ["--at", at] : []), ...(to ? ["--to", to] : []), ...(lines ? ["--lines", lines] : []), ...(mods ? ["--mods", mods] : [])];
  if (cmd === "click" && at) return console.log(ax(["click", app, ...where, ...how]));
  if (cmd === "drag") return console.log(ax(["drag", app, ...where]));
  if (cmd === "scroll" && args[0] && !at && BROWSER.test(app) && webRead(app, url)) {
    const dir = args[0], n = +(lines || 5);
    if (args[1]) return console.log(`${webDo(app, url, "SHOW", webTarget(app, url, args[1]))} ${args[1]}`);
    if (dir === "up" || dir === "down") return console.log(webDo(app, url, "SCROLL_BY", null, String((dir === "down" ? 1 : -1) * n * 40)));
  }
  if (cmd === "scroll" && args[0]) return console.log(ax(["scroll", app, ...args.slice(0, 2), ...where, ...(args[1] ? was(app, args[1]) : [])]));
  const secret = flag(args, "--secret");
  const keys = args.includes("--keys") && args.splice(args.indexOf("--keys"), 1).length > 0;
  const real = args.includes("--real") && args.splice(args.indexOf("--real"), 1).length > 0;
  const [target, ...rest] = args;
  // a web page: act through JavaScript (--real: a real mouse click at the control, for pages
  // that ignore script clicks); a browser that blocks JavaScript falls through to Accessibility
  if (BROWSER.test(app) && !keys && !at && !how.length && !mods && (cmd === "click" || cmd === "type") && target) {
    const it = webTarget(app, url, target, cmd === "type" ? "TYPE_TEXT" : undefined);
    if (it) {
      if (cmd === "click" && real) {
        const p = JSON.parse(webDo(app, url, "LOCATE", it));
        return console.log(ax(["click", app, "--at", `${p.x},${p.y}`]).replace(/^clicked/, `clicked ${it.role} "${it.label}"`));
      }
      if (cmd === "click") return console.log(`${webDo(app, url, "CLICK", it)} ${it.role} "${it.label}"`);
      const text = secret ? process.env[secret] : rest.join(" ");
      if (!text) throw new Error(secret ? `--secret ${secret}: $${secret} is empty` : "type needs TEXT or --secret ENVVAR");
      return console.log(`${webDo(app, url, "TYPE_TEXT", it, text)} into "${it.label}"`);
    }
  }
  if (BROWSER.test(app) && cmd === "key" && /^(return|enter)$/i.test(target || "") && webRead(app, url)) return console.log(webDo(app, url, "PRESS_ENTER"));
  if (cmd === "click" && target) return console.log(ax(["click", app, target, ...was(app, target), ...how, ...where]));
  if (cmd === "key" && target) return console.log(ax(["key", app, target, ...how]));
  if (cmd === "menu" && target) return console.log(ax(["menu", app, target]));
  if (cmd === "type" && target) {
    const text = secret ? process.env[secret] : rest.join(" ");
    if (!text) throw new Error(secret ? `--secret ${secret}: $${secret} is empty` : "type needs TEXT or --secret ENVVAR");
    return console.log(ax(["type", app, target, ...was(app, target), ...(keys ? ["--keys"] : []), ...how], text));
  }
  throw failure(USAGE, 2);
}

// waitFor polls the window (page, in a browser) until TEXT shows in a control's label or
// value, the window title or the window's text, or with --gone until it does not; a timeout
// exits 4 and names what the window showed last, so a wrong TEXT is told from a slow app.
function waitFor(app, url, args) {
  const gone = args.includes("--gone") && args.splice(args.indexOf("--gone"), 1).length > 0;
  const secs = flag(args, "--timeout") ?? "30";
  if (!/^\d+(\.\d+)?$/.test(secs)) throw failure("--timeout takes seconds", 2);
  const want = args.join(" ").toLowerCase();
  let last = "";
  for (const t0 = Date.now(); ;) {
    let shows = false;
    try {
      const w = webRead(app, url), d = w ? { window: w.title, items: w.items, context: w.context } : dump(app);
      last = `window "${d.window}"`;
      shows = [d.window, ...d.items.flatMap((it) => [it.label, it.value || ""]), ...d.context]
        .some((t) => (t || "").toLowerCase().includes(want));
    } catch (e) { if (!NOT_THERE.test(e.message)) throw e; last = e.message; } // no window yet: keep waiting
    if (shows !== gone) return console.log(`${gone ? "gone" : "shows"}: ${args.join(" ")} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    if (Date.now() - t0 >= +secs * 1000) throw failure(`timed out after ${secs} s waiting for ${args.join(" ")}${gone ? " to go" : ""}; last saw ${last}`, 4);
    pause(150);
  }
}

const surfaceOf = (app, web) => web ? `web page in ${app}` : `macOS app (${app})`;

const FLOW_USAGE = `usage: macpilot flow --app NAME [options] "GOAL"

Runs an independent inner Vision+AX agent subprocess against any LLM (no hardcoded model).
Use MACPILOT_FLOW_* env vars to give macpilot flow its own fast model without changing your outer agent.

Options:
  --app NAME             target macOS app (name, bundle id, or pid) [required]
  --provider NAME        anthropic | gemini | deepseek | openai | openrouter
  --model MODEL          model id for the chosen provider or gateway
  --url BASE_URL         OpenAI-compatible (/v1) or Anthropic (/v1/messages) endpoint
  --effort LEVEL         low (default) | medium | high | none (auto-escalates if stuck/zoom)
  --vision MODE          auto (default) | always | never
  --until TEXT           finish immediately once TEXT appears in the window (case-insensitive)
  --value NAME=TEXT      supply text locally (only NAME is shown to the model)
  --secret NAME=ENVVAR   read secret from $ENVVAR locally (never sent to the model)
  --steps N              max model rounds (default 15)
  --dry-run              print proposed batch without executing
  --allow-risky          permit actions flagged as pay/delete/send/move/run/agree
  --engine agent|jev     force multi-step LLM agent or TypeSafe Jev loop

Environment variables (decoupled from outer agent):
  MACPILOT_FLOW_PROVIDER      provider name (anthropic, gemini, deepseek, openai, openrouter)
  MACPILOT_FLOW_MODEL         model id (fallback: MACPILOT_MODEL, DECISION_MODEL)
  MACPILOT_FLOW_URL           custom gateway or local Ollama URL (fallback: DECISION_URL)
  MACPILOT_FLOW_API_KEY       API key (fallback: DECISION_KEY, MACPILOT_API_KEY, provider key)
  MACPILOT_FLOW_EFFORT        default effort level (default: low)

Examples:
  # 1. Direct provider (Anthropic / Gemini / DeepSeek / OpenAI / OpenRouter)
  export MACPILOT_FLOW_PROVIDER=gemini MACPILOT_FLOW_MODEL=<model-id> GEMINI_API_KEY=<key>
  macpilot flow --app "System Settings" "Open About"

  # 2. Corporate or local gateway (OpenAI-compatible or Anthropic /v1/messages)
  export MACPILOT_FLOW_URL="https://gateway.example/v1" MACPILOT_FLOW_MODEL=<model-id> MACPILOT_FLOW_API_KEY=<key>
  macpilot flow --app Lark "Mute notifications for 1 hour"

  # 3. Local Ollama (no API key needed)
  macpilot flow --app Notes --url http://127.0.0.1:11434/v1 --model <local-model> "Create a note"

  # 4. One-off override + local secret
  macpilot flow --app "MyApp" --provider anthropic --model <model-id> --secret pw=APP_PW "Sign in"`;

async function flow(args) {
  if (!args.length || args.includes("-h") || args.includes("--help")) {
    console.log(FLOW_USAGE);
    return;
  }
  const { parseAgentArgs, resolveEngine, resolveProvider, runAgent, structuralSig } = await libAgent();
  const argv = args.flatMap((a, i, all) => all[i - 1] === "--secret" // NAME=ENVVAR -> NAME=value
    ? [a.replace(/=(.*)$/, (_, v) => { if (!process.env[v]) throw new Error(`--secret ${a}: $${v} is empty`); return "=" + process.env[v]; })] : [a]);
  const o = parseAgentArgs(argv, ["--app"], FLOW_USAGE);
  if (!o.app) throw failure("--app NAME is required (the terminal is usually the front app)", 2);
  if (o.until && resolveEngine(o) === "jev") throw failure("--until requires --engine agent", 2);
  if (BROWSER.test(o.app)) await loadWeb();
  aimAtOwn(o.app);
  if (resolveEngine(o) === "jev") {
    const { run, startKey } = await libJev();
    const key = startKey(); // overlaps the app launch and first Accessibility read
    await ensureRunning(o.app);
    const web = !!webRead(o.app);
    return await run({ key, o, surface: surfaceOf(o.app, web), driver: { observe: observer(o.app), act: flowAct(o.app, web), scroll: false } });
  }
  let provider;
  try { provider = resolveProvider(o); } catch (e) { throw failure(e.message, 2); }
  const { warm } = await libJev();
  warm(provider.url); // opens the TCP+TLS connection before the daemon and app checks so setup overlaps them
  const { createAxDaemon } = await libDaemon();
  const image = await libImage();
  const daemon = createAxDaemon({ bin: driver(), env: process.env });
  try {
    await ensureRunning(o.app, (a) => daemon.call(a));
    const web = !!webRead(o.app);
    const resolveLabel = web ? (await libPlan()).resolve : null;
    const pidKey = /^\d+$/.test(o.app) ? o.app : await daemon.call(["pid", o.app]);
    await runAgent({
      provider,
      o,
      surface: surfaceOf(o.app, web),
      driver: agentDriver(o.app, web, daemon, pidKey, { structuralSig, image, resolveLabel }),
    });
  } finally {
    await daemon.close();
  }
}

const wasArgs = (t) => ["--was", t.label, t.role];
const dumpObs = (d) => ({ items: d.items, context: d.context, where: { app: d.app, window: d.window }, sig: JSON.stringify([d.window, d.items, d.context]) });

// makeObserver reads the surface once, re-reading at most twice within a 150 ms total wall
// budget while unchanged (zero sleep once changed; skips pointless AX polling when the AX
// tree is empty, e.g. canvas/vision-only apps).
function makeObserver(app, readDumpAsync) {
  const readObs = async () => {
    if (BROWSER.test(app)) {
      const w = webRead(app);
      if (w) return webObs(w, app);
    }
    return dumpObs(await readDumpAsync());
  };
  return async (before) => {
    const t0 = Date.now();
    let o = await readObs();
    if (before === undefined || (o.items.length === 0 && o.context.length === 0)) return o;
    for (let i = 0; o.sig === before && i < 2; i++) {
      const left = 150 - (Date.now() - t0);
      if (left <= 0) break;
      await sleep(Math.min(40, left));
      o = await readObs();
    }
    return o;
  };
}

// agentDriver adapts macpilot's persistent `macpilot-ax serve` daemon, web JS, SkyLight and native frame capture to lib/agent.mjs.
function agentDriver(app, web, daemon, pidKey, deps = {}) {
  const { structuralSig, image, resolveLabel } = deps;
  const dCall = (args, stdin = "") => daemon.call(args, stdin);
  const dAct = (args, stdin = "") => leaseAsync(pidKey, app, () => dCall(args, stdin));
  const readDump = async () => JSON.parse(await dCall(["dump", app]));
  const shotFromFrame = (f) => ({
    image: { width: f.thumb.width, height: f.thumb.height, rgba: Buffer.from(f.thumb.rgbaBase64, "base64") },
    encoded: { base64: f.base64, mediaType: f.mediaType },
    winW: f.winW,
    winH: f.winH,
    ...(f.region ? { region: f.region } : {}),
  });
  const settleWait = () => sleep(50);
  const nativeObserve = async (before) => {
    let o = dumpObs(await readDump());
    if (before === undefined || o.sig !== before || (o.items.length === 0 && o.context.length === 0)) return o;
    await settleWait();
    return dumpObs(await readDump());
  };
  const observeWithShot = async (before) => {
    const grab = async () => {
      const d = JSON.parse(await dCall(["dump", app, "--frame",
        "--max", String(image.IMAGE_MAX_EDGE), "--quality", String(image.IMAGE_QUALITY)]));
      return { obs: dumpObs(d), shot: d.frame ? shotFromFrame(d.frame) : null };
    };
    let r = await grab();
    if (before !== undefined && r.obs.sig === before && (r.obs.items.length > 0 || r.obs.context.length > 0)) {
      await settleWait();
      r = await grab();
    }
    return r;
  };
  // Dynamic label targets may belong to a sheet/dialog opened by an earlier step in the same batch:
  // zero delay when already present, brief poll up to 800ms while the sheet animates in.
  const actLabel = async (fn) => {
    for (const t0 = Date.now(); ;) {
      try { return await fn(); }
      catch (e) {
        if (!/^nothing matches/i.test(e.message) || Date.now() - t0 >= 800) throw e;
        await sleep(80);
      }
    }
  };
  const findWebLabel = (label, kind) => {
    const w = webRead(app);
    if (!w) throw new Error(`nothing matches "${label}"`);
    return resolveLabel(webObs(w, app), label, kind);
  };
  const clickWeb = async (it, btn) => {
    if (btn.length) {
      const p = JSON.parse(webDo(app, undefined, "LOCATE", it));
      return dAct(["click", app, "--at", `${p.x},${p.y}`, ...btn]);
    }
    return `${webDo(app, undefined, "CLICK", it)} ${it.role} "${it.label}"`;
  };
  const typeOne = async (f, fTarget, fPx) => {
    const display = f.value_name ? `value=${f.value_name}` : `"${f.resolvedText.slice(0, 24)}"`;
    if (fTarget) {
      if (web) { webDo(app, undefined, "TYPE_TEXT", fTarget, f.resolvedText); return `typed ${display} into "${fTarget.label}"`; }
      await dAct(["act", app, fTarget.ref, "TYPE_TEXT", ...wasArgs(fTarget)], f.resolvedText);
      return `typed ${display} into "${fTarget.label}"`;
    }
    if (f.label) {
      if (web) {
        const it = await actLabel(() => findWebLabel(f.label, "TYPE_TEXT"));
        webDo(app, undefined, "TYPE_TEXT", it, f.resolvedText);
        return `typed ${display} into "${it.label}"`;
      }
      await actLabel(() => dAct(["type", app, f.label], f.resolvedText));
      return `typed ${display} into "${f.label}"`;
    }
    if (fPx) await dAct(["click", app, "--at", `${fPx.x},${fPx.y}`]);
    await dAct(["type", app], f.resolvedText);
    return `typed ${display} into ${app}`;
  };
  return {
    observe: web ? makeObserver(app, readDump) : nativeObserve,
    // Watch natively via AXObserver push events + structuralSig over the async daemon pipe;
    // skip for browsers whose webRead uses blocking osascript.
    ...(web ? {} : {
      observeWithShot,
      async watchSig() { return structuralSig(dumpObs(await readDump())); },
      async subscribeWatch(onChange) {
        const unsub = daemon.onEvent((ev) => {
          if (ev.event === "ax-change") onChange(ev);
        });
        try {
          await dCall(["watch-start", app]);
        } catch {
          unsub();
          return null;
        }
        let stopped = false;
        return () => {
          unsub();
          if (stopped) return Promise.resolve();
          stopped = true;
          return dCall(["watch-stop"]).catch(() => {});
        };
      },
    }),
    async shot(opts) {
      const args = ["frame", app, "--max", String(image.IMAGE_MAX_EDGE), "--quality", String(opts?.crop ? image.ZOOM_QUALITY : image.IMAGE_QUALITY)];
      if (opts?.crop) args.push("--crop", `${opts.crop.x},${opts.crop.y},${opts.crop.w},${opts.crop.h}`);
      return shotFromFrame(JSON.parse(await dCall(args)));
    },
    async act(step, { target, px, toPx, itemsByRef }) {
      const btn = step.button === "right" ? ["--right"] : step.button === "double" ? ["--double"] : [];
      if (step.action === "click") {
        if (target) {
          if (web) return clickWeb(target, btn);
          if (btn.length) return dAct(["click", app, "@" + target.ref, ...wasArgs(target), ...btn]);
          await dAct(["act", app, target.ref, "CLICK", ...wasArgs(target)]);
          return `clicked ${target.role} "${target.label}"`;
        }
        if (step.label) {
          if (web) return clickWeb(await actLabel(() => findWebLabel(step.label, "CLICK")), btn);
          return actLabel(() => dAct(["click", app, step.label, ...btn]));
        }
        return dAct(["click", app, "--at", `${px.x},${px.y}`, ...btn]);
      }
      if (step.action === "drag") return dAct(["drag", app, "--at", `${px.x},${px.y}`, "--to", `${toPx.x},${toPx.y}`]);
      if (step.action === "type") return typeOne(step, target, px);
      if (step.action === "fill") {
        const parts = [];
        for (const f of step.fields) {
          const ft = f.ref ? itemsByRef?.get(f.ref) : null;
          parts.push(await typeOne(f, ft, null));
        }
        return `filled ${parts.length} field(s): ${parts.join(", ")}`;
      }
      if (step.action === "key") {
        if (web && /^(return|enter)$/i.test(step.combo)) return webDo(app, undefined, "PRESS_ENTER");
        return dAct(["key", app, step.combo]);
      }
      if (step.action === "scroll") {
        if (web && !px && !target && !step.label && (step.direction === "up" || step.direction === "down"))
          return webDo(app, undefined, "SCROLL_BY", null, String((step.direction === "down" ? 1 : -1) * step.lines * 40));
        if (target) return dAct(["scroll", app, step.direction, "@" + target.ref, ...wasArgs(target), "--lines", String(step.lines)]);
        if (step.label) return actLabel(() => dAct(["scroll", app, step.direction, step.label, "--lines", String(step.lines)]));
        return dAct(["scroll", app, step.direction, ...(px ? ["--at", `${px.x},${px.y}`] : []), "--lines", String(step.lines)]);
      }
      if (step.action === "menu") return dAct(["menu", app, step.path]);
      throw new Error(`unsupported action: ${step.action}`);
    },
  };
}

// flowAct is the flow loop's action: the driver re-reads the window and refuses if the
// ref no longer names this control.
function flowAct(app, web) {
  if (web) return async (op, target, text) => { const r = webDo(app, undefined, op, target, text);
    return target ? `${r} ${target.role} "${target.label}"` : r; };
  return async (op, target, text) => {
    ax(["act", app, target ? target.ref : "0", op, "--was", target ? target.label : "", target ? target.role : ""], text || "");
    return op === "TYPE_TEXT" ? `typed a value into "${target.label}"` : op === "CLICK" ? `clicked ${target.role} "${target.label}"` : "pressed Enter";
  };
}

const observer = (app) => makeObserver(app, async () => dump(app));

// plan runs a caller-supplied JSON plan (lib/plan.mjs): deterministic steps with
// observable postconditions, one bounded recovery through the flow loop above,
// and an independent final check against the plan's own success assertions.
async function planCmd(args) {
  const dryRun = args.includes("--dry-run") && args.splice(args.indexOf("--dry-run"), 1).length > 0;
  const app = flag(args, "--app");
  if (!app) throw new Error("--app NAME is required");
  // anything else is refused, --allow-risky included: a plan never presses a risky control
  if (args.length !== 1 || (args[0].startsWith("--") && args[0] !== "-")) throw new Error(`plan takes one JSON file (or - for stdin), --app and --dry-run; got ${JSON.stringify(args)}`);
  const file = args[0];
  const { parsePlan, runPlan } = await libPlan();
  const { startKey, run } = await libJev();
  if (BROWSER.test(app)) await loadWeb();
  const plan = parsePlan(file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8"));
  const key = startKey();
  await ensureRunning(app);
  const observe = observer(app), web = !!webRead(app);
  const act = web ? async (s, item) => { webDo(app, undefined, s.op === "type" ? "TYPE_TEXT" : "CLICK", item, s.op === "type" ? s.text : "");
    return s.op === "type" ? `typed into "${item.label}"` : `clicked ${item.role} "${item.label}"`; } : async (s, item) => {
    ax(["act", app, item.ref, s.op === "type" ? "TYPE_TEXT" : "CLICK", "--was", item.label, item.role], s.op === "type" ? s.text : "");
    return s.op === "type" ? `typed into "${item.label}"` : `clicked ${item.role} "${item.label}"`;
  };
  const flowTo = (goal) => run({ key, o: { goal, steps: 15, minConf: 0.6, values: [], dryRun: false, allowRisky: false },
    surface: surfaceOf(app, web),
    driver: { observe, act: flowAct(app, web), scroll: web } });
  const result = await runPlan(plan, { observe, act, flow: flowTo }, { dryRun });
  const ok = result.ok || (dryRun && !result.stopped); // a dry run that hits a safety stop fails
  console.log(`${ok ? "plan done" : "plan failed"}: ${JSON.stringify(result)}`);
  process.exitCode = ok ? 0 : 1;
}

// setup builds the driver and gets the one permission macOS requires: it asks for
// Accessibility, opens that settings page and waits for the switch.
async function setup() {
  const { hasAgentConfig } = await libAgent();
  const rows = [];
  rows.push(["node", `node ${process.version}`]);
  let built = true;
  try { driver(); rows.push(["driver (Swift)", "built"]); }
  catch (e) { built = false; rows.push(["driver (Swift)", e.message]); }
  if (built) {
    let state = ax(["trusted", "--prompt"]);
    if (state !== "granted") {
      console.log("Turn on the app you run macpilot from (your terminal or agent app) in the page that opened.");
      execFileSync("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
      for (let i = 0; i < 120 && state !== "granted"; i++) { await sleep(1000); state = ax(["trusted"]); }
    }
    rows.push(["Accessibility permission", state === "granted" ? "granted" : "not granted: System Settings > Privacy & Security > Accessibility"]);
  }
  const flowModel = process.env.MACPILOT_FLOW_MODEL || process.env.MACPILOT_MODEL || process.env.DECISION_MODEL;
  const flowEffort = process.env.MACPILOT_FLOW_EFFORT || "low";
  const decider = process.env.TYPESAFE_API_KEY ? "TYPESAFE_API_KEY set (Jev)"
    : (process.env.MACPILOT_FLOW_URL || process.env.DECISION_URL) ? `flow URL set (${flowModel || "set --model / MACPILOT_FLOW_MODEL"}, effort=${flowEffort})`
    : hasAgentConfig() ? `agent provider env set (${flowModel || "pass --model / MACPILOT_FLOW_MODEL"}, effort=${flowEffort})`
    : "not configured (optional — manual commands work without one; run `macpilot flow --help` to pick any LLM)";
  rows.push(["flow model", decider]);
  for (const [k, v] of rows) console.log(`${k.padEnd(24)} ${v}`);
  if (!process.env.TYPESAFE_API_KEY && !flowModel) {
    console.log([
      "",
      "Configure `macpilot flow` with any LLM (decoupled from your outer agent):",
      "  export MACPILOT_FLOW_PROVIDER=gemini MACPILOT_FLOW_MODEL=<model-id> GEMINI_API_KEY=<key>",
      "  # or custom gateway / Ollama: export MACPILOT_FLOW_URL=http://127.0.0.1:11434/v1 MACPILOT_FLOW_MODEL=<model-id>",
      "  macpilot flow --help",
    ].join("\n"));
  }
  if (rows.some(([, v]) => /needs Swift|not granted/.test(v))) process.exitCode = 1;
}


// The console session is locked: the framebuffer is the wallpaper (no window has a
// frame) and every click lands on the lock screen, so a shot taken here is not a
// report of the desktop. Same source the driver reads (2026-11-26).
function screenLocked() {
  const io = spawnSync("ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8", timeout: 5000 });
  if (io.status !== 0 || !io.stdout) return false;
  const v = spawnSync("plutil", ["-extract", "IOConsoleUsers.0.CGSSessionScreenIsLocked", "raw", "-"],
    { input: io.stdout, encoding: "utf8", timeout: 5000 });
  return (v.stdout || "").trim() === "true";
}

// vnc: Screen Sharing input needs no Accessibility, so it is the way back when the grant is gone.
async function vnc(args) {
  const { defaultHost, vncCmd } = await libVnc();
  const take = (name) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const env = take("--secret"), user = take("--user") || process.env.USER, host = take("--host") || defaultHost();
  if (!env || !args.length) throw failure("usage: macpilot vnc --secret ENVVAR STEP...  (macpilot with no command lists the steps)", 2);
  const password = process.env[env];
  if (!password) throw failure(`${env} is not set`, 2);
  if (screenLocked()) {
    // Say so before the steps run: an agent that reads the shot as "the desktop is
    // empty" or a click as landed spends the next ten calls on a wrong picture.
    process.stderr.write("macpilot vnc: the screen is locked — steps go to the lock screen and a shot is the "
      + "wallpaper, not the desktop; unlock first (key space, type the password, key return)\n");
  }
  await vncCmd(args, { password, user, host });
}

// allow: answer the privacy prompts a command raises while it runs, the way the secrets tool
// expects 1Password's Authorize. Only removable-volume and local-network access is granted;
// any other prompt (iCloud Drive, Photos, control) is left for a person and named on stderr.
const SELF = fileURLToPath(import.meta.url);
const GRANTABLE = /removable volume|devices on (?:your )?local networks?/i;
const leftAlone = new Set();
// notify: a command told, once, about each prompt left for a person (allow --watch)
function sweepPrompts(only, notify = []) {
  for (let n = 0; n < 6; n++) {
    const d = spawnSync(process.execPath, [SELF, "dump", "--app", "UserNotificationCenter"], { encoding: "utf8", timeout: 10000 });
    const text = (d.stdout || "").split("\n").find((l) => l.startsWith("text:"));
    if (!text) return;
    const name = text.match(/“([^”]+)”/)?.[1] || "?";
    if (!GRANTABLE.test(text) || (only && name !== only)) {
      if (!leftAlone.has(text)) {
        leftAlone.add(text); process.stderr.write(`macpilot allow: left for a person: ${text.slice(6)}\n`);
        if (notify.length) spawn(notify[0], [...notify.slice(1), `macOS permission prompt waiting: ${text.slice(6)}`], { stdio: "ignore" }).on("error", () => {});
      }
      return;
    }
    const c = spawnSync(process.execPath, [SELF, "click", "--app", "UserNotificationCenter", "Allow"], { encoding: "utf8", timeout: 15000 });
    process.stderr.write(`macpilot allow: ${name}: ${/removable/i.test(text) ? "removable volume" : "local network"} ${c.status === 0 ? "allowed" : "click failed"}\n`);
    if (c.status !== 0) return;
  }
}

// allow --watch [-- NOTIFY...]: answer prompts the moment one opens, for as long as it runs (a service).
// The driver reports each new UserNotificationCenter window from an AX notification: no polling.
function watch(command, only, can) {
  if (!can) throw failure("macpilot allow --watch: Accessibility is not granted to this process", 1);
  const w = spawn(driver(), ["watch", "UserNotificationCenter"], { stdio: ["ignore", "pipe", "inherit"] });
  let buf = "";
  w.stdout.on("data", (d) => {
    buf += d; const lines = buf.split("\n"); buf = lines.pop();
    for (const l of lines) if (l === "window") { leftAlone.clear(); sweepPrompts(only, command); } else if (l) process.stderr.write(`macpilot allow: ${l}\n`);
  });
  return new Promise((resolve) => w.on("exit", (c) => { process.exitCode = c ?? 1; resolve(); }));
}

async function allow(args) {
  const sep = args.indexOf("--");
  const opts = sep < 0 ? args : args.slice(0, sep), command = sep < 0 ? [] : args.slice(sep + 1);
  const only = flag(opts, "--for");
  // Without Accessibility a sweep cannot read or click a prompt, and each try is one more TCC check:
  // Hive gates under Symphony polled every 3 s and kept tccd's queue full, so SN850X reads hung (2026-11-19).
  const can = ax(["trusted"]) === "granted";
  if (opts.includes("--watch")) return watch(command, only, can);
  if (!command.length) {  // a sweep that cannot click must not report success
    if (!can) throw failure("macpilot allow: Accessibility is not granted to this process", 1);
    return sweepPrompts(only);
  }
  if (!can) process.stderr.write("macpilot allow: Accessibility is not granted here; prompts are left for a person\n");
  const child = spawn(command[0], command.slice(1), { stdio: "inherit" });
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => child.kill(s));
  let code = null, wake;
  const done = (c) => { if (code === null) code = c; wake?.(); };
  child.on("exit", (c, sig) => done(c ?? (sig ? 128 : 1)));
  child.on("error", (e) => { process.stderr.write(`macpilot allow: ${command[0]}: ${e.message}\n`); done(127); });
  // a sweep costs ~0.25 s of CPU; a prompt blocks CMD anyway, so 3 s between sweeps is free. The wait ends
  // the moment CMD exits, and without the grant there is nothing to sweep, so it only waits for CMD.
  while (code === null) {
    if (can) sweepPrompts(only);
    await new Promise((r) => { wake = r; if (can) setTimeout(r, 3000); });
  }
  if (can) sweepPrompts(only);
  process.exitCode = code;
}

const [cmd, ...args] = process.argv.slice(2);
try { await (cmd === "flow" ? flow(args) : cmd === "plan" ? planCmd(args) : cmd === "setup" ? setup(args) : cmd === "allow" ? allow(args) : cmd === "vnc" ? vnc(args) : cmd ? manual(cmd, args) : Promise.reject(failure(USAGE, 2))); }
catch (e) {
  const code = typeof e.code === "number" ? e.code : NOT_THERE.test(e.message) ? 3 : 1;
  console.error(`macpilot ${cmd || ""}: ${e.message}`);
  if (APP && / has no window$/.test(e.message)) { const ways = otherWays(APP); if (ways) console.error(ways); } // a menu-bar app
  // agent-desktop's retry disposition: say whether running the same command again is safe
  if (code !== 2) console.error(code === 1 ? "retry: dump first; the action may have taken effect" : "retry: safe, nothing was done");
  process.exitCode = code;
}
