import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  assessEffect, buildSystemPrompt, compactMessagesForCache, dedupeControls, DESKTOP_TOOL, effectiveEffort,
  formatSurfaceDelta, InvalidPlanError, parseAgentArgs, pruneOldImages, resolveEngine, resolveProvider,
  runAgent, structuralSig, validateBatch,
} from "../lib/agent.mjs";
import { makeSolid, makeStriped, sseResponse } from "./helpers.mjs";

const makeObs = (window, items = [], context = []) => ({
  where: { app: "TestApp", window },
  items,
  context,
  sig: JSON.stringify([window, items, context]),
});

const openaiToolReply = (steps, id = "tc_1", extra = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{
      message: {
        content: null,
        tool_calls: [{ id, type: "function", function: { name: "desktop", arguments: JSON.stringify({ steps, ...extra }) } }],
      },
    }],
  }),
});

const anthropicToolReply = (steps, id = "tu_1", extra = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    content: [{ type: "tool_use", id, name: "desktop", input: { steps, ...extra } }],
  }),
});

const sseAnthropicTool = (argsJson, id = "tu_sse") => sseResponse([
  `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "desktop" } })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: argsJson } })}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
]);

const noSleep = async () => {};

describe("resolveProvider (multi-provider, zero hardcoded models)", () => {
  for (const { id, opts, env, expectApi, expectUrl, expectKey } of [
    { id: "anthropic", opts: { provider: "anthropic", model: "m-claude" }, env: { ANTHROPIC_API_KEY: "ak" }, expectApi: "anthropic", expectUrl: "https://api.anthropic.com/v1/messages", expectKey: "ak" },
    { id: "gemini", opts: { provider: "gemini", model: "m-gem" }, env: { GEMINI_API_KEY: "gk" }, expectApi: "openai", expectUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", expectKey: "gk" },
    { id: "deepseek", opts: { provider: "deepseek", model: "m-ds" }, env: { DEEPSEEK_API_KEY: "dk" }, expectApi: "openai", expectUrl: "https://api.deepseek.com/v1/chat/completions", expectKey: "dk" },
    { id: "openai", opts: { provider: "openai", model: "m-oai" }, env: { OPENAI_API_KEY: "ok" }, expectApi: "openai", expectUrl: "https://api.openai.com/v1/chat/completions", expectKey: "ok" },
    { id: "openrouter", opts: { provider: "openrouter", model: "m-or" }, env: { OPENROUTER_API_KEY: "ork" }, expectApi: "openai", expectUrl: "https://openrouter.ai/api/v1/chat/completions", expectKey: "ork" },
    { id: "custom-openai-url", opts: { model: "m-local" }, env: { DECISION_URL: "http://127.0.0.1:11434/v1" }, expectApi: "openai", expectUrl: "http://127.0.0.1:11434/v1/chat/completions", expectKey: "" },
    { id: "custom-anthropic-url", opts: { url: "https://gw.corp/v1/messages", model: "m-corp" }, env: { DECISION_KEY: "ck" }, expectApi: "anthropic", expectUrl: "https://gw.corp/v1/messages", expectKey: "ck" },
    { id: "auto-detect-deepseek", opts: {}, env: { DEEPSEEK_API_KEY: "dk2", MACPILOT_MODEL: "m-ds2" }, expectApi: "openai", expectUrl: "https://api.deepseek.com/v1/chat/completions", expectKey: "dk2" },
  ]) {
    test(`resolves ${id}`, () => {
      const p = resolveProvider(opts, env);
      assert.equal(p.api, expectApi);
      assert.equal(p.url, expectUrl);
      assert.equal(p.key, expectKey);
      assert.ok(p.model);
    });
  }

  test("rejects missing model, missing provider, and unknown provider", () => {
    assert.throws(() => resolveProvider({}, { OPENAI_API_KEY: "k" }), /no model specified/);
    assert.throws(() => resolveProvider({ model: "m" }, {}), /no provider configured/);
    assert.throws(() => resolveProvider({ provider: "bogus", model: "m" }, {}), /unknown provider/);
  });

  for (const { id, o, env, want } of [
    { id: "explicit-jev-wins", o: { engine: "jev", provider: "openai", model: "m" }, env: { OPENAI_API_KEY: "k" }, want: "jev" },
    { id: "explicit-agent-wins", o: { engine: "agent" }, env: { TYPESAFE_API_KEY: "tk" }, want: "agent" },
    { id: "typesafe-defaults-to-jev", o: {}, env: { TYPESAFE_API_KEY: "tk" }, want: "jev" },
    { id: "provider-flag-picks-agent", o: { provider: "deepseek", model: "m" }, env: { TYPESAFE_API_KEY: "tk" }, want: "agent" },
    { id: "decision-url-picks-agent", o: {}, env: { DECISION_URL: "http://x/v1" }, want: "agent" },
    { id: "provider-key-without-typesafe-picks-agent", o: {}, env: { ANTHROPIC_API_KEY: "ak" }, want: "agent" },
  ]) {
    test(`resolveEngine: ${id}`, () => {
      assert.equal(resolveEngine(o, env), want);
    });
  }
});

describe("assessEffect (asymmetric risk gate)", () => {
  for (const { id, step, control, winText, expectRisky, expectEffect } of [
    { id: "benign-click", step: { action: "click", effect: "none" }, control: { label: "General" }, winText: "Settings", expectRisky: false },
    { id: "model-cannot-downgrade-delete", step: { action: "click", effect: "none" }, control: { label: "Delete Account" }, winText: "", expectRisky: true, expectEffect: "delete" },
    { id: "chinese-pay-blocked", step: { action: "click", effect: "none" }, control: { label: "確認付款" }, winText: "", expectRisky: true, expectEffect: "pay" },
    { id: "generic-confirm-on-risky-window", step: { action: "click", effect: "none" }, control: { label: "OK" }, winText: "Erase all content and settings?", expectRisky: true, expectEffect: "delete" },
    { id: "generic-confirm-on-benign-window", step: { action: "click", effect: "none" }, control: { label: "OK" }, winText: "Apply the new theme?", expectRisky: false },
    { id: "model-escalation-honored", step: { action: "click", effect: "pay" }, control: { label: "Next" }, winText: "Checkout", expectRisky: true, expectEffect: "pay" },
    { id: "destructive-shortcut", step: { action: "key", combo: "cmd+delete", effect: "none" }, control: null, winText: "", expectRisky: true, expectEffect: "delete" },
  ]) {
    test(id, () => {
      const r = assessEffect(step, control, winText);
      assert.equal(r.risky, expectRisky);
      if (expectEffect) assert.equal(r.effect, expectEffect);
    });
  }
});

describe("validateBatch & parseAgentArgs", () => {
  const baseCtx = {
    itemsByRef: new Map([["1", { ref: "1", role: "Button", label: "Search", kind: "CLICK" }]]),
    valuesByName: new Map([["pw", { name: "pw", text: "secret-val" }]]),
    strictValues: false,
    activeZoom: null,
    zoomCount: 0,
    visionMode: "auto",
  };

  for (const { id, args, ctx, pattern } of [
    { id: "empty-batch", args: { steps: [] }, ctx: baseCtx, pattern: /step count/ },
    { id: "solo-mixed", args: { steps: [{ action: "click", ref: "1", effect: "none" }, { action: "done", effect: "none" }] }, ctx: baseCtx, pattern: /solo action/ },
    { id: "unknown-ref", args: { steps: [{ action: "click", ref: "99", effect: "none" }] }, ctx: baseCtx, pattern: /unknown ref/ },
    { id: "invalid-zoom-box", args: { steps: [{ action: "zoom", x: 900, y: 0, w: 200, h: 100, effect: "none" }] }, ctx: baseCtx, pattern: /invalid zoom/ },
    { id: "zoom-budget-exhausted", args: { steps: [{ action: "zoom", x: 0, y: 0, w: 100, h: 100, effect: "none" }] }, ctx: { ...baseCtx, zoomCount: 3 }, pattern: /budget/ },
    { id: "nested-zoom", args: { steps: [{ action: "zoom", x: 0, y: 0, w: 100, h: 100, effect: "none" }] }, ctx: { ...baseCtx, activeZoom: { region: { x: 0, y: 0, w: 200, h: 200 } } }, pattern: /nested zoom/ },
    { id: "strict-values-blocks-literal", args: { steps: [{ action: "type", ref: "1", text: "abc", effect: "none" }] }, ctx: { ...baseCtx, strictValues: true }, pattern: /strict-values/ },
    { id: "vision-never-blocks-look", args: { steps: [{ action: "look", effect: "none" }] }, ctx: { ...baseCtx, visionMode: "never" }, pattern: /vision never/ },
    { id: "removed-wait-action", args: { steps: [{ action: "wait", ms: 500, effect: "none" }] }, ctx: baseCtx, pattern: /unknown action/ },
  ]) {
    test(`rejects ${id}`, () => {
      assert.throws(() => validateBatch(args, ctx), (e) => e instanceof InvalidPlanError && pattern.test(e.message));
    });
  }

  test("parseAgentArgs parses provider, model, vision and value flags", () => {
    const o = parseAgentArgs(
      ["Open About", "--app", "System Settings", "--provider", "deepseek", "--model", "ds-v", "--vision", "always", "--value", "q=a=b"],
      ["--app"],
    );
    assert.equal(o.goal, "Open About");
    assert.equal(o.app, "System Settings");
    assert.equal(o.provider, "deepseek");
    assert.equal(o.model, "ds-v");
    assert.equal(o.vision, "always");
    assert.deepEqual(o.values, [{ name: "q", text: "a=b" }]);
  });

  test("pruneOldImages and compactMessagesForCache preserve append-only prefix until high-water", () => {
    const msgs = [1, 2, 3, 4].map((n) => ({ role: "user", text: `m${n}`, images: [{ base64: `img${n}`, mediaType: "image/png" }] }));
    const pruned = pruneOldImages(msgs, 2);
    assert.equal(pruned[0].images.length, 0);
    assert.equal(pruned[1].images.length, 0);
    assert.equal(pruned[2].images[0].base64, "img3");
    assert.equal(pruned[3].images[0].base64, "img4");

    // Below or at highWater: zero mutation so KV-cache prefix stays byte-identical
    const snap = msgs.slice();
    assert.equal(compactMessagesForCache(msgs, { highWater: 4, keep: 2 }), false);
    for (let i = 0; i < msgs.length; i++) assert.strictEqual(msgs[i], snap[i]);

    // Above highWater: compacts in-place down to keep
    msgs.push({ role: "user", text: "m5", images: [{ base64: "img5", mediaType: "image/jpeg" }] });
    assert.equal(compactMessagesForCache(msgs, { highWater: 4, keep: 2 }), true);
    assert.equal(msgs[0].images.length, 0);
    assert.equal(msgs[2].images.length, 0);
    assert.equal(msgs[3].images[0].base64, "img4");
    assert.equal(msgs[4].images[0].base64, "img5");
  });
});

describe("token optimizations: locator dedupe, earlier compaction, compact prompt/schema", () => {
  test("dedupeControls collapses wrapper+inner duplicates and exact copies, keeping refs valid", () => {
    const wrapped = [
      { ref: "1", role: "Row", label: "Open", kind: "CLICK" },
      { ref: "2", role: "Button", label: "Open", kind: "CLICK" },
      { ref: "3", role: "Button", label: "Cancel", kind: "CLICK" },
    ];
    assert.deepEqual(dedupeControls(wrapped).map((it) => it.ref), ["2", "3"]);

    const exact = [
      { ref: "4", role: "Button", label: "Save", kind: "CLICK" },
      { ref: "5", role: "Button", label: "Save", kind: "CLICK" },
    ];
    assert.deepEqual(dedupeControls(exact).map((it) => it.ref), ["4"]);

    // Distinct controls sharing a label but not a role/kind are never dropped.
    const distinct = [
      { ref: "6", role: "Button", label: "Search", kind: "CLICK" },
      { ref: "7", role: "TextField", label: "Search", kind: "TYPE_TEXT" },
      { ref: "8", role: "Button", label: "Item", kind: "CLICK" },
      { ref: "9", role: "Button", label: "Item", kind: "CLICK", state: "disabled" },
    ];
    assert.deepEqual(dedupeControls(distinct).map((it) => it.ref), ["6", "7", "8", "9"]);

    // Overlapping geometry merges co-located wrapper/actionable pairs; far-apart ones stay.
    const overlapping = [
      { ref: "10", role: "Group", label: "Play", kind: "CLICK", frame: { x: 10, y: 10, w: 80, h: 30 } },
      { ref: "11", role: "Button", label: "Play", kind: "CLICK", frame: { x: 12, y: 11, w: 76, h: 28 } },
    ];
    assert.deepEqual(dedupeControls(overlapping).map((it) => it.ref), ["11"]);
    const separate = [
      { ref: "12", role: "Group", label: "Play", kind: "CLICK", frame: { x: 0, y: 0, w: 40, h: 20 } },
      { ref: "13", role: "Button", label: "Play", kind: "CLICK", frame: { x: 400, y: 300, w: 40, h: 20 } },
    ];
    assert.deepEqual(dedupeControls(separate).map((it) => it.ref), ["12", "13"]);
  });

  test("runAgent excludes dropped wrapper refs from ByRef while keeping inner button refs", async () => {
    const obs = makeObs("Toolbar", [
      { ref: "1", role: "Row", label: "Open", kind: "CLICK" },
      { ref: "2", role: "Button", label: "Open", kind: "CLICK" },
    ]);
    const seenBodies = [];
    const acted = [];
    let turn = 0;
    const res = await runAgent({
      provider: { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: { goal: "Open", steps: 5, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: {
        observe: async () => obs,
        act: async (step, { target }) => { acted.push({ ref: step.ref, target: target?.ref }); return "clicked"; },
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          seenBodies.push(req.body);
          turn++;
          if (turn === 1) return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "d1");
          if (turn === 2) return openaiToolReply([{ action: "click", ref: "2", effect: "none" }], "d2");
          return openaiToolReply([{ action: "done", summary: "ok", effect: "none" }], "d3");
        },
      },
    });
    assert.equal(res.ok, true);
    const initText = JSON.parse(seenBodies[0]).messages[1].content;
    assert.doesNotMatch(initText, /@1 \[Row/);
    assert.match(initText, /@2 \[Button\/CLICK\] "Open"/);
    assert.deepEqual(acted, [{ ref: "2", target: "2" }]);
  });

  test("image compaction defaults trigger earlier, keeping 1 image (2 during active zoom)", () => {
    const mk = (n) => ({ role: "user", text: `m${n}`, images: [{ base64: `img${n}`, mediaType: "image/jpeg" }] });
    const three = [1, 2, 3].map(mk);
    const snap = three.slice();
    // 1-2 round flows (3 image turns) stay append-only: zero mutation for KV cache
    assert.equal(compactMessagesForCache(three), false);
    for (let i = 0; i < three.length; i++) assert.strictEqual(three[i], snap[i]);

    const four = [...three, mk(4)];
    assert.equal(compactMessagesForCache(four), true);
    assert.equal(four[0].images.length, 0);
    assert.match(four[0].text, /earlier screenshot omitted/);
    assert.equal(four[1].images.length, 0);
    assert.equal(four[2].images.length, 0);
    assert.equal(four[3].images[0].base64, "img4");

    // Active close-up zoom keeps the crop plus the previous full-window image.
    const zoomed = [1, 2, 3, 4].map(mk);
    assert.equal(compactMessagesForCache(zoomed, { activeZoom: true }), true);
    assert.equal(zoomed[1].images.length, 0);
    assert.equal(zoomed[2].images[0].base64, "img3");
    assert.equal(zoomed[3].images[0].base64, "img4");

    const pruned = pruneOldImages([1, 2, 3].map(mk));
    assert.equal(pruned[1].images.length, 0);
    assert.equal(pruned[2].images[0].base64, "img3");
  });

  test("compact system prompt and tool schema keep every rule, parameter and safety guard", () => {
    const sys = buildSystemPrompt("macOS app TestApp", "Do the thing");
    for (const needle of [
      "1-8", '"ref"', '"label"', '"fill"', "0-1000", "{x,y,w,h}", "Never guess coordinates", "max 3",
      '"effect"', "none, pay, delete, send, move, run, agree", "irreversible or external",
      "done", "blocked", "captcha", "login", "permission prompt", "earlier step", "in this batch",
      "blindly repeat", "visibly confirmed",
    ]) {
      assert.ok(sys.includes(needle), `system prompt lost "${needle}"`);
    }

    const root = DESKTOP_TOOL.parameters, step = root.properties.steps.items, props = step.properties;
    assert.equal(DESKTOP_TOOL.name, "desktop");
    assert.deepEqual(root.required, ["steps"]);
    assert.equal(root.properties.expect.type, "string");
    assert.equal(root.properties.steps.maxItems, 8);
    assert.deepEqual(step.required, ["action", "effect"]);
    assert.deepEqual(props.action.enum, ["click", "drag", "type", "fill", "key", "scroll", "menu", "zoom", "look", "done", "blocked"]);
    assert.deepEqual(props.effect.enum, ["none", "pay", "delete", "send", "move", "run", "agree"]);
    for (const name of ["ref", "label", "fields", "x", "y", "to_x", "to_y", "w", "h", "button", "text", "value_name", "combo", "direction", "lines", "path", "summary", "reason"]) {
      assert.ok(name in props, `schema lost parameter "${name}"`);
    }
    assert.deepEqual([props.x.minimum, props.x.maximum, props.y.minimum, props.y.maximum], [0, 1000, 0, 1000]);
    assert.deepEqual([props.to_x.minimum, props.to_x.maximum, props.to_y.minimum, props.to_y.maximum], [0, 1000, 0, 1000]);
    assert.deepEqual([props.w.minimum, props.w.maximum, props.h.minimum, props.h.maximum], [10, 500, 10, 500]);
    assert.deepEqual([props.lines.minimum, props.lines.maximum], [1, 50]);
    assert.deepEqual(props.button.enum, ["left", "right", "double"]);
    assert.deepEqual(props.direction.enum, ["up", "down", "left", "right"]);
    assert.equal(props.fields.items.properties.ref.type, "string");
    assert.equal(props.fields.items.properties.label.type, "string");
    assert.equal(props.fields.items.properties.text.type, "string");
    assert.equal(props.fields.items.properties.value_name.type, "string");

    // Dynamic-label, fill, reference, typing and safety guidance stay in the descriptions.
    const desc = (p) => props[p].description || "";
    for (const needle of ['"ref"', '"label"', '"fill"', "0-1000", '"effect"', '"zoom"', '"done"', '"blocked"', "max 3", "earlier step in the same batch"]) {
      assert.ok(DESKTOP_TOOL.description.includes(needle), `tool description lost ${needle}`);
    }
    assert.match(desc("ref"), /'12'/);
    assert.match(desc("label"), /earlier step/);
    assert.match(desc("fields"), /ref or label/);
    assert.match(desc("fields"), /value_name/);
    assert.match(desc("value_name"), /--value/);
    assert.match(desc("value_name"), /never invent/);
    assert.match(desc("combo"), /cmd\+k/);
    assert.match(desc("path"), /File > New/);
    assert.match(desc("effect"), /irreversible/);
  });
});

describe("runAgent end-to-end flows", () => {
  test("executes multi-step batch with local secret value (never sent to model)", async () => {
    const sentBodies = [];
    let turn = 0;
    const fetchFn = async (_u, req) => {
      sentBodies.push(req.body);
      if (++turn === 1) {
        return openaiToolReply([
          { action: "type", ref: "1", value_name: "token", effect: "none" },
          { action: "key", combo: "return", effect: "none" },
        ]);
      }
      return openaiToolReply([{ action: "done", summary: "submitted", effect: "none" }]);
    };
    const acted = [];
    let obsN = 0;
    const views = [
      makeObs("Search", [{ ref: "1", role: "TextField", label: "Query", kind: "TYPE_TEXT" }]),
      makeObs("Results", [{ ref: "1", role: "StaticText", label: "Found", kind: "CLICK" }]),
    ];
    const driver = {
      observe: async () => views[Math.min(obsN++, views.length - 1)],
      act: async (step, { target }) => { acted.push({ action: step.action, ref: target?.ref, text: step.resolvedText, combo: step.combo }); return step.action; },
    };
    const res = await runAgent({
      provider: { name: "deepseek", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: { goal: "Search", steps: 5, vision: "never", values: [{ name: "token", text: "TOP-secret-99" }], allowRisky: false, dryRun: false },
      surface: "test app",
      driver,
      log: () => {},
      io: { fetchFn, sleepFn: noSleep },
    });
    assert.equal(res.ok, true);
    assert.equal(res.actions, 2);
    assert.equal(acted[0].text, "TOP-secret-99");
    assert.equal(acted[1].combo, "return");
    assert.ok(sentBodies.every((b) => !b.includes("TOP-secret-99")));
  });

  test("auto-vision + close-up zoom maps crop coords to window points and guards staleness", async () => {
    const img1 = makeSolid(200, 100, 20, 20, 20);
    const imgAfterClick = makeSolid(200, 100, 20, 20, 20);
    for (let y = 30; y < 70; y++) for (let x = 60; x < 100; x++) {
      const i = (y * 200 + x) * 4;
      imgAfterClick.rgba[i] = 240; imgAfterClick.rgba[i + 1] = 240; imgAfterClick.rgba[i + 2] = 240;
    }
    const shots = [
      { image: img1, imgW: 200, imgH: 100, winW: 1000, winH: 500 }, // initial auto-vision shot
      { image: img1, imgW: 200, imgH: 100, winW: 1000, winH: 500 }, // zoom verification shot (unchanged -> crop)
      { image: imgAfterClick, imgW: 200, imgH: 100, winW: 1000, winH: 500 }, // post-click shot (changed!)
    ];
    let shotIdx = 0, turn = 0;
    const clickedAt = [];
    const fetchFn = async (_u, req) => {
      turn++;
      const body = JSON.parse(req.body);
      if (turn === 1) return anthropicToolReply([{ action: "zoom", x: 200, y: 200, w: 400, h: 400, effect: "none" }]);
      if (turn === 2) return anthropicToolReply([{ action: "click", x: 500, y: 500, effect: "none" }]);
      // Verify tool_result reported visible change near target.
      const last = JSON.stringify(body.messages.at(-1));
      assert.match(last, /visible change near target/);
      return anthropicToolReply([{ action: "done", summary: "clicked canvas", effect: "none" }]);
    };
    const driver = {
      observe: async () => makeObs("Canvas", []),
      shot: async () => shots[Math.min(shotIdx++, shots.length - 1)],
      act: async (step, { px }) => { clickedAt.push(px); return `clicked at ${px.x},${px.y}`; },
    };
    const res = await runAgent({
      provider: { name: "anthropic", api: "anthropic", url: "https://example.test/v1/messages", key: "k", model: "m" },
      o: { goal: "Click chart", steps: 6, vision: "auto", values: [], allowRisky: false, dryRun: false },
      surface: "canvas app",
      driver,
      log: () => {},
      io: { fetchFn, sleepFn: noSleep },
    });
    assert.equal(res.ok, true);
    // Zoom box x:[200..600], y:[200..600]; crop point (500,500) -> full (400,400) -> window (400,200).
    assert.deepEqual(clickedAt, [{ x: 400, y: 200 }]);
  });

  test("stale zoom rejects crop and returns fresh full window when target region drifted", async () => {
    const imgBefore = makeSolid(200, 100, 10, 10, 10);
    const imgDrifted = makeSolid(200, 100, 220, 220, 220);
    const shots = [
      { image: imgBefore, imgW: 200, imgH: 100, winW: 200, winH: 100 },
      { image: imgDrifted, imgW: 200, imgH: 100, winW: 200, winH: 100 },
    ];
    let shotIdx = 0, turn = 0;
    const fetchFn = async (_u, req) => {
      turn++;
      if (turn === 1) return openaiToolReply([{ action: "zoom", x: 100, y: 100, w: 300, h: 300, effect: "none" }]);
      assert.match(req.body, /Target region changed/);
      return openaiToolReply([{ action: "done", effect: "none" }]);
    };
    await runAgent({
      provider: { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: { goal: "Check", steps: 4, vision: "always", values: [], allowRisky: false, dryRun: false },
      surface: "test",
      driver: { observe: async () => makeObs("Win", []), shot: async () => shots[Math.min(shotIdx++, shots.length - 1)], act: async () => "ok" },
      log: () => {},
      io: { fetchFn, sleepFn: noSleep },
    });
    assert.equal(turn, 2);
  });

  test("risky step aborts entire batch before step 1 executes", async () => {
    const acted = [];
    const fetchFn = async () => openaiToolReply([
      { action: "click", ref: "1", effect: "none" },
      { action: "click", ref: "2", effect: "none" }, // locally detected as Delete
    ]);
    const obs = makeObs("Settings", [
      { ref: "1", role: "Button", label: "General", kind: "CLICK" },
      { ref: "2", role: "Button", label: "Delete Account", kind: "CLICK" },
    ]);
    await assert.rejects(
      runAgent({
        provider: { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
        o: { goal: "Clean", steps: 5, vision: "never", values: [], allowRisky: false, dryRun: false },
        surface: "test",
        driver: { observe: async () => obs, act: async (s) => { acted.push(s); return "ok"; } },
        log: () => {},
        io: { fetchFn, sleepFn: noSleep },
      }),
      /risky step 2.*nothing executed/,
    );
    assert.equal(acted.length, 0);
  });

  test("local scroll verification, fallback text JSON, 429 retry, and stuck circuit breaker", async () => {
    const striped0 = makeStriped(160, 180, 0);
    const stripedScrolled = makeStriped(160, 180, -24);
    const shots = [
      { image: striped0, imgW: 160, imgH: 180, winW: 160, winH: 180 },
      { image: stripedScrolled, imgW: 160, imgH: 180, winW: 160, winH: 180 },
      // 3 static shots to trigger stuck breaker
      { image: stripedScrolled, imgW: 160, imgH: 180, winW: 160, winH: 180 },
      { image: stripedScrolled, imgW: 160, imgH: 180, winW: 160, winH: 180 },
      { image: stripedScrolled, imgW: 160, imgH: 180, winW: 160, winH: 180 },
    ];
    let shotIdx = 0, calls = 0, sawScrollVerified = false;
    const fetchFn = async (_u, req) => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, text: async () => "rate limited" };
      if (calls === 2) {
        // Return JSON inside plain text content (fallback parser, no tool_calls).
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: '```json\n{"steps":[{"action":"scroll","direction":"down","lines":5,"effect":"none"}]}\n```' } }] }),
        };
      }
      if (req.body.includes("scroll verified")) sawScrollVerified = true;
      return openaiToolReply([{ action: "click", x: 500, y: 500, effect: "none" }]);
    };
    await assert.rejects(
      runAgent({
        provider: { name: "gemini", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
        o: { goal: "Scroll and click", steps: 10, vision: "always", values: [], allowRisky: false, dryRun: false },
        surface: "test",
        driver: { observe: async () => makeObs("List", []), shot: async () => shots[Math.min(shotIdx++, shots.length - 1)], act: async () => "ok" },
        log: () => {},
        io: { fetchFn, sleepFn: noSleep },
      }),
      /last 3 rounds produced no visible or AX change/,
    );
    assert.equal(sawScrollVerified, true);
  });

  test("self-repairs InvalidPlanError without touching desktop and stops mid-batch on stale ref", async () => {
    let calls = 0;
    const acted = [];
    const fetchFn = async (_u, req) => {
      calls++;
      if (calls === 1) return openaiToolReply([{ action: "click", ref: "999", effect: "none" }]); // bad ref -> repair
      if (calls === 2) {
        assert.match(req.body, /Invalid plan/);
        return openaiToolReply([
          { action: "click", ref: "1", effect: "none" },
          { action: "click", ref: "2", effect: "none" }, // will throw stale ref
          { action: "key", combo: "return", effect: "none" }, // must be skipped!
        ]);
      }
      assert.match(req.body, /remaining steps skipped/);
      return openaiToolReply([{ action: "done", effect: "none" }]);
    };
    const obs = makeObs("App", [
      { ref: "1", role: "Button", label: "One", kind: "CLICK" },
      { ref: "2", role: "Button", label: "Two", kind: "CLICK" },
    ]);
    const res = await runAgent({
      provider: { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: { goal: "Test recovery", steps: 5, vision: "never", values: [], allowRisky: false, dryRun: false },
      surface: "test",
      driver: {
        observe: async () => obs,
        act: async (step) => {
          if (step.ref === "2") throw new Error("stale ref 2");
          acted.push(step.ref || step.combo);
          return "ok";
        },
      },
      log: () => {},
      io: { fetchFn, sleepFn: noSleep },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(acted, ["1"]);
  });

  test("Phase 2: pipelines SSE steps before stream ends and aborts immediately on mid-stream risky step", async () => {
    // 1. Step 1 executes BEFORE chunk 2 (step 2) is pulled from the stream!
    const acted = [];
    let step1DoneBeforeStep2Streamed = false;
    let turn = 0;
    const obs1 = makeObs("Prefs", [
      { ref: "1", role: "Button", label: "Appearance", kind: "CLICK" },
      { ref: "2", role: "Button", label: "General", kind: "CLICK" },
    ]);
    const obs2 = makeObs("General", obs1.items);
    let obsN = 0;
    const res = await runAgent({
      provider: { name: "anthropic", api: "anthropic", url: "https://example.test/v1/messages", key: "k", model: "m" },
      o: { goal: "Open Appearance then General", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false },
      surface: "test",
      driver: {
        observe: async () => (obsN++ === 0 ? obs1 : obs2),
        act: async (step) => { acted.push(step.ref); return `clicked ${step.ref}`; },
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          turn++;
          if (turn === 1) {
            return sseResponse([
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "desktop" } })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"steps":[{"action":"click","ref":"1","effect":"none"},' } })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"action":"click","ref":"2","effect":"none"}]}' } })}\n\n`,
              `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
            ], {
              signal: req.signal,
              onPull: async (idx) => {
                if (idx === 2) {
                  await new Promise((r) => setImmediate(r));
                  step1DoneBeforeStep2Streamed = acted.includes("1") && !acted.includes("2");
                }
              },
            });
          }
          return anthropicToolReply([{ action: "done", summary: "ok", effect: "none" }]);
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(step1DoneBeforeStep2Streamed, true);
    assert.deepEqual(acted, ["1", "2"]);

    // 2. Mid-stream risky step aborts HTTP stream and never executes Delete!
    const riskyActed = [];
    let aborted = false;
    const riskyObs = makeObs("Account", [
      { ref: "1", role: "Button", label: "Next", kind: "CLICK" },
      { ref: "2", role: "Button", label: "Delete Account", kind: "CLICK" },
    ]);
    await assert.rejects(
      () => runAgent({
        provider: { name: "anthropic", api: "anthropic", url: "https://example.test/v1/messages", key: "k", model: "m" },
        o: { goal: "Delete account", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false },
        surface: "test",
        driver: {
          observe: async () => riskyObs,
          act: async (step) => { riskyActed.push(step.ref); return "ok"; },
        },
        log: () => {},
        io: {
          sleepFn: noSleep,
          fetchFn: async (_u, req) => {
            req.signal?.addEventListener("abort", () => { aborted = true; });
            return sseResponse([
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_2", name: "desktop" } })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"steps":[{"action":"click","ref":"1","effect":"none"},{"action":"click","ref":"2","effect":"none"}]}' } })}\n\n`,
              `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
            ], { signal: req.signal });
          },
        },
      }),
      /risky step 2/,
    );
    assert.equal(aborted, true);
    assert.equal(riskyActed.includes("2"), false);
  });

  test("Phase 2: parallel watcher aborts stale inference on external drift and ignores volatile values", async () => {
    const a = makeObs("Clock", [{ ref: "1", role: "TextField", label: "Time", kind: "TYPE_TEXT", value: "12:00:01" }]);
    const b = makeObs("Clock", [{ ref: "1", role: "TextField", label: "Time", kind: "TYPE_TEXT", value: "12:00:02" }]);
    assert.equal(structuralSig(a), structuralSig(b));

    const loadingObs = makeObs("Loading", [{ ref: "1", role: "Button", label: "Cancel", kind: "CLICK" }]);
    const readyObs = makeObs("Ready", [{ ref: "1", role: "Button", label: "Continue", kind: "CLICK" }]);

    for (const [api, url, stream, reply] of [
      ["openai", "https://example.test/v1/chat/completions", true, openaiToolReply],
      ["anthropic", "https://example.test/v1/messages", false, anthropicToolReply],
      ["openai", "https://example.test/v1/chat/completions", false, openaiToolReply],
    ]) {
      let currentObs = loadingObs;
      let fetchCalls = 0;
      const res = await runAgent({
        provider: { name: api, api, url, key: "k", model: "m" },
        o: { goal: "Wait for ready", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream },
        surface: "test",
        driver: {
          observe: async () => currentObs,
          watchSig: async () => structuralSig(currentObs),
          act: async () => "ok",
        },
        log: () => {},
        io: {
          watchIntervalMs: 10,
          sleepFn: noSleep,
          fetchFn: async (_u, req) => {
            fetchCalls++;
            if (fetchCalls === 1) {
              // Simulate external UI change while LLM is still thinking
              currentObs = readyObs;
              return await new Promise((_resolve, reject) => {
                req.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
              });
            }
            assert.match(req.body, /Window changed while deciding/);
            assert.match(req.body, /Continue/);
            return reply([{ action: "done", summary: "saw ready", effect: "none" }]);
          },
        },
      });
      assert.equal(res.ok, true);
      assert.equal(fetchCalls, 2);
    }
  });

  test("Phase 3: native JPEG frame + Retina zoom + Anthropic prompt-cache breakpoints + AXObserver push watcher", async () => {
    // 1. Native pre-encoded JPEG + Retina crop + Anthropic cache_control & auto tool_choice
    const sentPayloads = [];
    const actedPts = [];
    const thumbA = makeSolid(40, 20, [20, 40, 60, 255]);
    const thumbB = makeSolid(40, 20, [200, 10, 10, 255]);
    let turn = 0;
    let shotCount = 0;
    const res1 = await runAgent({
      provider: { name: "anthropic", api: "anthropic", url: "https://example.test/v1/messages", key: "k", model: "m" },
      o: { goal: "Zoom and click canvas", steps: 5, vision: "always", values: [], allowRisky: false, dryRun: false, stream: false },
      surface: "test",
      driver: {
        observe: async () => makeObs("Canvas", []),
        shot: async (opts) => {
          shotCount++;
          if (opts?.crop) {
            return {
              image: thumbA,
              encoded: { base64: "CROP_JPEG_B64", mediaType: "image/jpeg", dataUrl: "data:image/jpeg;base64,CROP_JPEG_B64" },
              region: { x: 200, y: 100, w: 400, h: 400 },
              winW: 1000,
              winH: 500,
            };
          }
          return {
            image: shotCount <= 2 ? thumbA : thumbB,
            encoded: { base64: `FULL_JPEG_${shotCount}`, mediaType: "image/jpeg", dataUrl: `data:image/jpeg;base64,FULL_JPEG_${shotCount}` },
            winW: 1000,
            winH: 500,
          };
        },
        act: async (_s, { px }) => { actedPts.push(px); return "clicked"; },
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          sentPayloads.push(JSON.parse(req.body));
          turn++;
          if (turn === 1) return anthropicToolReply([{ action: "zoom", x: 200, y: 100, w: 400, h: 400, effect: "none" }], "tu_z");
          if (turn === 2) return anthropicToolReply([{ action: "click", x: 500, y: 500, effect: "none" }], "tu_c");
          return anthropicToolReply([{ action: "done", summary: "ok", effect: "none" }], "tu_d");
        },
      },
    });
    assert.equal(res1.ok, true);
    // Midpoint (500,500) of region (200..600, 100..500) -> full (400, 300) -> window (400, 150)
    assert.deepEqual(actedPts, [{ x: 400, y: 150 }]);
    // Anthropic prompt caching & Claude 5.5 compatible tool_choice
    const p1 = sentPayloads[0];
    assert.deepEqual(p1.tool_choice, { type: "auto" });
    assert.deepEqual(p1.system[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(p1.tools[0].cache_control, { type: "ephemeral" });
    assert.equal(p1.messages[0].content[0].source.media_type, "image/jpeg");
    assert.equal(p1.messages[0].content[0].source.data, "FULL_JPEG_1");
    assert.deepEqual(p1.messages[0].content.at(-1).cache_control, { type: "ephemeral" });
    // Turn 2 received native Retina crop JPEG directly and kept Turn 1 prefix intact
    const p2 = sentPayloads[1];
    assert.equal(p2.messages[0].content[0].source.data, "FULL_JPEG_1");
    assert.equal(p2.messages[2].content[0].content[0].source.data, "CROP_JPEG_B64");
    assert.deepEqual(p2.messages[2].content[0].cache_control, { type: "ephemeral" });

    // 2. Native AXObserver push watcher: 0 polling calls, ignores benign events, aborts on real drift, cleans up
    const obsA = makeObs("Loading", [{ ref: "1", role: "Button", label: "Cancel", kind: "CLICK" }]);
    const obsB = makeObs("Ready", [{ ref: "1", role: "Button", label: "Continue", kind: "CLICK" }]);
    let currentObs = obsA;
    let watchSigCalls = 0;
    let unsubCount = 0;
    let pushEvent = null;
    let calls = 0;
    const res2 = await runAgent({
      provider: { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: { goal: "Wait for ready", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false },
      surface: "test",
      driver: {
        observe: async () => currentObs,
        watchSig: async () => { watchSigCalls++; return structuralSig(currentObs); },
        subscribeWatch: async (cb) => {
          pushEvent = cb;
          return () => { unsubCount++; pushEvent = null; };
        },
        act: async () => "ok",
      },
      log: () => {},
      io: {
        watchIntervalMs: 60_000, // huge interval proves drift came from push, not polling
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          calls++;
          if (calls === 1) {
            return await new Promise((_resolve, reject) => {
              req.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
              setImmediate(() => {
                // Benign AX event first (sig unchanged) -> must NOT abort
                pushEvent?.({ event: "ax-change", notification: "AXLayoutChanged" });
                setImmediate(() => {
                  // Real structural drift -> must abort immediately
                  currentObs = obsB;
                  pushEvent?.({ event: "ax-change", notification: "AXTitleChanged" });
                });
              });
            });
          }
          return openaiToolReply([{ action: "done", summary: "pushed", effect: "none" }]);
        },
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(calls, 2);
    assert.ok(watchSigCalls >= 2);
    assert.equal(unsubCount, 2);
  });

  test("Phase 4: decoupled MACPILOT_FLOW_* config, --effort auto-escalation, and 400 effort fallback", async () => {
    // 1. MACPILOT_FLOW_* overrides MAC_* / DECISION_* cleanly without touching outer agent env
    const p = resolveProvider({}, {
      MACPILOT_MODEL: "outer-heavy",
      MACPILOT_FLOW_PROVIDER: "anthropic",
      MACPILOT_FLOW_MODEL: "inner-fast",
      MACPILOT_FLOW_API_KEY: "flow-key",
    });
    assert.equal(p.name, "anthropic");
    assert.equal(p.model, "inner-fast");
    assert.equal(p.key, "flow-key");
    assert.equal(resolveEngine({}, { MACPILOT_FLOW_MODEL: "inner-fast", TYPESAFE_API_KEY: "jev" }), "agent");

    // 2. --effort defaults to low, respects MACPILOT_FLOW_EFFORT and off->none, auto-escalates on zoom/repair/stuck
    assert.equal(parseAgentArgs(["do task"], [], "", {}).effort, "low");
    assert.equal(parseAgentArgs(["do task"], [], "", { MACPILOT_FLOW_EFFORT: "medium" }).effort, "medium");
    assert.equal(parseAgentArgs(["--effort", "off", "do task"], [], "", {}).effort, "none");
    assert.equal(effectiveEffort("low"), "low");
    assert.equal(effectiveEffort("low", { repair: 1 }), "medium");
    assert.equal(effectiveEffort("low", { stuckStreak: 1 }), "medium");
    assert.equal(effectiveEffort("medium", { activeZoom: true }), "high");
    assert.equal(effectiveEffort("none", { repair: 1 }), null);

    // 3. Anthropic sends output_config.effort=low, escalates to medium on zoom; OpenAI falls back cleanly on HTTP 400
    const anthPayloads = [];
    let aTurn = 0;
    const thumb = makeSolid(40, 20, [10, 20, 30, 255]);
    const aRes = await runAgent({
      provider: { name: "anthropic", api: "anthropic", url: "https://example.test/v1/messages", key: "k", model: "m" },
      o: { goal: "Test effort", steps: 4, vision: "always", values: [], allowRisky: false, dryRun: false, stream: false, effort: "low" },
      surface: "test",
      driver: {
        observe: async () => makeObs("Win", []),
        shot: async (opts) => ({
          image: thumb,
          encoded: { base64: opts?.crop ? "CROP" : "FULL", mediaType: "image/jpeg" },
          ...(opts?.crop ? { region: { x: 100, y: 100, w: 300, h: 300 } } : {}),
          winW: 1000,
          winH: 500,
        }),
        act: async () => "ok",
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          anthPayloads.push(JSON.parse(req.body));
          aTurn++;
          if (aTurn === 1) return anthropicToolReply([{ action: "zoom", x: 100, y: 100, w: 300, h: 300, effect: "none" }], "t1");
          return anthropicToolReply([{ action: "done", summary: "ok", effect: "none" }], "t2");
        },
      },
    });
    assert.equal(aRes.ok, true);
    assert.deepEqual(anthPayloads[0].output_config, { effort: "low" });
    assert.deepEqual(anthPayloads[1].output_config, { effort: "medium" });

    // OpenAI-compatible endpoint rejecting reasoning_effort with HTTP 400 auto-retries without it and remembers
    const oaiPayloads = [];
    const oRes = await runAgent({
      provider: { name: "custom", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: { goal: "Fallback effort", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "low" },
      surface: "test",
      driver: {
        observe: async () => makeObs("Win", [{ ref: "1", role: "Button", label: "Next", kind: "CLICK" }]),
        act: async () => "clicked Next",
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          const body = JSON.parse(req.body);
          oaiPayloads.push(body);
          if (body.reasoning_effort) {
            return { ok: false, status: 400, text: async () => '{"error":"unknown field reasoning_effort"}' };
          }
          if (oaiPayloads.length === 2) return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "c1");
          return openaiToolReply([{ action: "done", summary: "done", effect: "none" }], "c2");
        },
      },
    });
    assert.equal(oRes.ok, true);
    assert.equal(oaiPayloads.length, 3);
    assert.equal(oaiPayloads[0].reasoning_effort, "low");
    assert.equal(oaiPayloads[1].reasoning_effort, undefined);
    assert.equal(oaiPayloads[1].temperature, 0);
    assert.equal(oaiPayloads[2].reasoning_effort, undefined);
  });

  test("Phase 4: dynamic label batch, multi-field fill (with local secrets + risk gate), and AX delta diff", async () => {
    // 1. Risk gate blocks risky dynamic label even before ref exists
    const riskyDyn = assessEffect({ action: "click", label: "Delete Account", effect: "none" }, null, "Settings");
    assert.equal(riskyDyn.risky, true);
    assert.equal(riskyDyn.effect, "delete");

    // 2. Dynamic label + fill executes cross-dialog flow in 1 round, keeping secret value local
    const items = [
      { ref: "1", role: "Button", label: "Export...", kind: "CLICK" },
      { ref: "2", role: "TextField", label: "Title", kind: "TYPE_TEXT" },
      { ref: "3", role: "TextField", label: "Notes", kind: "TYPE_TEXT" },
      { ref: "4", role: "Button", label: "Help", kind: "CLICK" },
      { ref: "5", role: "Button", label: "Close", kind: "CLICK" },
    ];
    let stateObs = makeObs("Editor", items, ["Draft"]);
    const acted = [];
    const seenBodies = [];
    let turn = 0;
    const res = await runAgent({
      provider: { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: {
        goal: "Fill form and export PDF",
        steps: 4,
        vision: "never",
        values: [{ name: "token", text: "TOP_SECRET_999" }],
        allowRisky: false,
        dryRun: false,
        stream: false,
        effort: "none",
      },
      surface: "test",
      driver: {
        observe: async () => stateObs,
        act: async (step) => {
          acted.push(step);
          if (step.action === "fill") {
            stateObs = makeObs("Editor", [
              items[0],
              { ...items[1], value: "Q4" },
              { ...items[2], value: "TOP_SECRET_999" },
              items[3],
              items[4],
            ], ["Draft", "Exported"]);
            return "filled 2 field(s)";
          }
          return `acted ${step.action} ${step.label || step.ref}`;
        },
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          seenBodies.push(req.body);
          turn++;
          if (turn === 1) {
            return openaiToolReply([
              {
                action: "fill",
                effect: "none",
                fields: [
                  { ref: "2", text: "Q4" },
                  { label: "Notes", value_name: "token" },
                ],
              },
              { action: "click", ref: "1", effect: "none" },
              { action: "click", label: "PDF", effect: "none" },
            ], "b1");
          }
          return openaiToolReply([{ action: "done", summary: "exported", effect: "none" }], "b2");
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(acted.length, 3);
    assert.equal(acted[0].action, "fill");
    assert.equal(acted[0].fields[1].resolvedText, "TOP_SECRET_999");
    assert.equal(acted[2].label, "PDF");
    // Round 2 used compact AX delta diff (eliding unchanged refs @1, @4..@5)
    assert.match(seenBodies[1], /\(delta\)/);
    assert.match(seenBodies[1], /Unchanged controls \(still valid\): @1, @4\.\.@5/);
    assert.match(seenBodies[1], /New visible text: Exported/);

    // 3. formatSurfaceDelta falls back to full formatSurface on window change
    const fullFallback = formatSurfaceDelta(makeObs("WinA", items), makeObs("WinB", items), [], false);
    assert.doesNotMatch(fullFallback, /\(delta\)/);
    assert.match(fullFallback, /@1 \[Button\/CLICK\] "Export\.\.\."/);
  });

  test("Phase 4: mid-batch Live Eyes aborts remaining static-ref steps on unexpected modal, allows dynamic label", async () => {
    const items = [
      { ref: "1", role: "Button", label: "Open", kind: "CLICK" },
      { ref: "2", role: "Button", label: "Next", kind: "CLICK" },
    ];
    let pushEv = null;
    const executed = [];
    let turn = 0;
    const res = await runAgent({
      provider: { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" },
      o: { goal: "Handle unexpected modal", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: {
        observe: async () => makeObs("Main", items),
        watchSig: async () => "sig",
        subscribeWatch: async (cb) => {
          pushEv = cb;
          return () => { pushEv = null; };
        },
        act: async (step) => {
          executed.push(step);
          if (step.ref === "1") {
            // Simulate an unexpected sheet appearing right after step 1
            pushEv?.({ event: "ax-change", notification: "AXSheetCreated" });
          }
          return "ok";
        },
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          turn++;
          if (turn === 1) {
            // Step 2 uses static ref @2 -> must be skipped when AXSheetCreated fires after step 1
            return openaiToolReply([
              { action: "click", ref: "1", effect: "none" },
              { action: "click", ref: "2", effect: "none" },
            ], "m1");
          }
          if (turn === 2) {
            assert.match(req.body, /unexpected modal AXSheetCreated/);
            // Step 2 uses dynamic label -> allowed to proceed into the newly opened sheet
            return openaiToolReply([
              { action: "click", ref: "1", effect: "none" },
              { action: "click", label: "Sheet OK", effect: "none" },
            ], "m2");
          }
          return openaiToolReply([{ action: "done", summary: "handled", effect: "none" }], "m3");
        },
      },
    });
    assert.equal(res.ok, true);
    // Round 1 ran only ref 1 (ref 2 skipped due to modal); Round 2 ran ref 1 AND dynamic label "Sheet OK"
    assert.deepEqual(
      executed.map((s) => s.ref || `label:${s.label}`),
      ["1", "1", "label:Sheet OK"],
    );
  });
});

describe("extreme latency: --until, expect, eager streaming, combined observeWithShot", () => {
  const openaiProvider = { name: "openai", api: "openai", url: "https://example.test/v1/chat/completions", key: "k", model: "m" };
  const anthropicProvider = { name: "anthropic", api: "anthropic", url: "https://example.test/v1/messages", key: "k", model: "m" };

  test("parseAgentArgs accepts --until", () => {
    assert.equal(parseAgentArgs(["Open", "--until", "Saved"], [], "", {}).until, "Saved");
    assert.equal(parseAgentArgs(["Open"], [], "", {}).until, "");
  });

  test("--until completes on initial observe with zero LLM rounds", async () => {
    let fetches = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Check", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none", until: "welcome" },
      surface: "test",
      driver: {
        observe: async () => makeObs("Notes", [{ ref: "1", role: "Button", label: "OK", kind: "CLICK" }], ["Welcome to Notes"]),
        act: async () => "ok",
      },
      log: () => {},
      io: { fetchFn: async () => { fetches++; return openaiToolReply([{ action: "done", effect: "none" }]); }, sleepFn: noSleep },
    });
    assert.equal(fetches, 0);
    assert.equal(res.ok, true);
    assert.equal(res.actions, 0);
    assert.equal(res.rounds, 0);
  });

  test("--until completes right after the post-action observe with no extra LLM round", async () => {
    const obs1 = makeObs("Editor", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }]);
    const obs2 = makeObs("Editor", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }], ["Saved changes"]);
    let obsN = 0, turns = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Save", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none", until: "saved changes" },
      surface: "test",
      driver: { observe: async () => (obsN++ === 0 ? obs1 : obs2), act: async () => "clicked Save" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async () => {
          turns++;
          return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "u1");
        },
      },
    });
    assert.equal(turns, 1);
    assert.equal(res.ok, true);
    assert.equal(res.actions, 1);
    assert.equal(res.rounds, 1);
    assert.equal(res.summary, 'matched "saved changes"');
  });

  test("--until rejects a premature done until the text is visible", async () => {
    const obs1 = makeObs("Editor", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }]);
    const obs2 = makeObs("Editor", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }], ["Saved: done"]);
    const bodies = [];
    let obsN = 0, turns = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Save", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none", until: "Saved: done" },
      surface: "test",
      driver: { observe: async () => (obsN++ === 0 ? obs1 : obs2), act: async () => "clicked Save" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          bodies.push(req.body);
          turns++;
          if (turns === 1) return openaiToolReply([{ action: "done", summary: "premature", effect: "none" }], "d1");
          return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "d2");
        },
      },
    });
    assert.equal(turns, 2);
    assert.match(bodies[1], /Not done: the window does not show/);
    assert.equal(res.ok, true);
    assert.equal(res.actions, 1);
    assert.equal(res.summary, 'matched "Saved: done"');
  });

  test("expect matched after a clean batch skips Round 2 completely", async () => {
    const obs1 = makeObs("Docs", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }]);
    const obs2 = makeObs("Docs", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }], ["Document saved"]);
    let obsN = 0, turns = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Save doc", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: { observe: async () => (obsN++ === 0 ? obs1 : obs2), act: async () => "clicked Save" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async () => {
          turns++;
          return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "e1", { expect: "Document saved" });
        },
      },
    });
    assert.equal(turns, 1);
    assert.equal(res.ok, true);
    assert.equal(res.actions, 1);
    assert.equal(res.rounds, 1);
    assert.equal(res.summary, 'verified "Document saved"');
  });

  test("expect not matched on screen silently continues to Round 2", async () => {
    const obs1 = makeObs("Docs", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }]);
    const obs2 = makeObs("Wait", [{ ref: "1", role: "Button", label: "Retry", kind: "CLICK" }], ["Something else"]);
    let obsN = 0, turns = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Save doc", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: { observe: async () => (obsN++ === 0 ? obs1 : obs2), act: async () => "clicked Save" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async () => {
          turns++;
          if (turns === 1) return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "e1", { expect: "Never appears" });
          return openaiToolReply([{ action: "done", summary: "second round", effect: "none" }], "e2");
        },
      },
    });
    assert.equal(turns, 2);
    assert.equal(res.rounds, 2);
    assert.equal(res.summary, "second round");
  });

  test("expect does not finish when the batch produced no change", async () => {
    const obs = makeObs("Docs", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }], ["Document saved"]);
    let turns = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Save doc", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: { observe: async () => obs, act: async () => "clicked Save" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async () => {
          turns++;
          if (turns === 1) return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "e1", { expect: "Document saved" });
          return openaiToolReply([{ action: "done", summary: "from round 2", effect: "none" }], "e2");
        },
      },
    });
    assert.equal(turns, 2);
    assert.equal(res.rounds, 2);
    assert.equal(res.summary, "from round 2");
  });

  test("Anthropic streamed calls send eager_input_streaming: true; non-stream omits it", async () => {
    const payloads = [];
    const driver = {
      observe: async () => makeObs("Win", [{ ref: "1", role: "Button", label: "OK", kind: "CLICK" }]),
      act: async () => "ok",
    };
    const fetchFn = async (_u, req) => {
      payloads.push(JSON.parse(req.body));
      return sseAnthropicTool('{"steps":[{"action":"done","summary":"ok","effect":"none"}]}');
    };
    const res = await runAgent({
      provider: anthropicProvider,
      o: { goal: "Check", steps: 3, vision: "never", values: [], allowRisky: false, dryRun: false, effort: "none" },
      surface: "test",
      driver,
      log: () => {},
      io: { fetchFn, sleepFn: noSleep },
    });
    assert.equal(res.ok, true);
    assert.equal(payloads[0].tools[0].eager_input_streaming, true);

    const plain = [];
    await runAgent({
      provider: anthropicProvider,
      o: { goal: "Check", steps: 3, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver,
      log: () => {},
      io: { fetchFn: async (_u, req) => { plain.push(JSON.parse(req.body)); return anthropicToolReply([{ action: "done", effect: "none" }]); }, sleepFn: noSleep },
    });
    assert.equal("eager_input_streaming" in plain[0].tools[0], false);
  });

  test("Anthropic eager_input_streaming HTTP 400 falls back automatically and remembers", async () => {
    const payloads = [];
    let turns = 0;
    const res = await runAgent({
      provider: anthropicProvider,
      o: { goal: "Check", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, effort: "none" },
      surface: "test",
      driver: {
        observe: async () => makeObs("Win", [{ ref: "1", role: "Button", label: "OK", kind: "CLICK" }]),
        act: async () => "ok",
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          const body = JSON.parse(req.body);
          payloads.push(body);
          if (body.tools[0].eager_input_streaming) {
            return { ok: false, status: 400, text: async () => '{"error":"eager_input_streaming: Extra inputs are not permitted"}' };
          }
          turns++;
          if (turns === 1) return sseAnthropicTool('{"steps":[{"action":"click","ref":"1","effect":"none"}]}', "t1");
          return sseAnthropicTool('{"steps":[{"action":"done","summary":"ok","effect":"none"}]}', "t2");
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(payloads.length, 3);
    assert.equal(payloads[0].tools[0].eager_input_streaming, true);
    assert.equal("eager_input_streaming" in payloads[1].tools[0], false);
    assert.equal("eager_input_streaming" in payloads[2].tools[0], false);
  });

  test("effort rejection retries without effort first, then drops eager_input_streaming on continued 400", async () => {
    const payloads = [];
    const res = await runAgent({
      provider: anthropicProvider,
      o: { goal: "Check", steps: 3, vision: "never", values: [], allowRisky: false, dryRun: false, effort: "low" },
      surface: "test",
      driver: { observe: async () => makeObs("Win", []), act: async () => "ok" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          const body = JSON.parse(req.body);
          payloads.push(body);
          if (body.output_config) {
            return { ok: false, status: 400, text: async () => '{"error":"output_config: Extra inputs are not permitted"}' };
          }
          if (body.tools[0].eager_input_streaming) {
            return { ok: false, status: 400, text: async () => '{"error":"eager_input_streaming: Extra inputs are not permitted"}' };
          }
          return sseAnthropicTool('{"steps":[{"action":"done","summary":"ok","effect":"none"}]}', "t1");
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(payloads.length, 3);
    assert.deepEqual(payloads[0].output_config, { effort: "low" });
    assert.equal(payloads[0].tools[0].eager_input_streaming, true);
    assert.equal(payloads[1].output_config, undefined);
    assert.equal(payloads[1].tools[0].eager_input_streaming, true);
    assert.equal(payloads[2].output_config, undefined);
    assert.equal("eager_input_streaming" in payloads[2].tools[0], false);
  });

  test("explicit eager_input_streaming rejection disables eager first and keeps effort", async () => {
    const payloads = [];
    const res = await runAgent({
      provider: anthropicProvider,
      o: { goal: "Check", steps: 3, vision: "never", values: [], allowRisky: false, dryRun: false, effort: "low" },
      surface: "test",
      driver: { observe: async () => makeObs("Win", []), act: async () => "ok" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          const body = JSON.parse(req.body);
          payloads.push(body);
          if (body.tools[0].eager_input_streaming) {
            return { ok: false, status: 400, text: async () => '{"error":"eager_input_streaming is not supported"}' };
          }
          return sseAnthropicTool('{"steps":[{"action":"done","summary":"ok","effect":"none"}]}', "t1");
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(payloads.length, 2);
    assert.deepEqual(payloads[1].output_config, { effort: "low" });
    assert.equal("eager_input_streaming" in payloads[1].tools[0], false);
  });

  test("driver.observeWithShot is used for initial (vision always) and post-action rounds", async () => {
    const shotA = { image: makeSolid(4, 2, 1, 2, 3), encoded: { base64: "INIT_JPEG", mediaType: "image/jpeg" }, winW: 100, winH: 50 };
    const shotB = { image: makeSolid(4, 2, 9, 8, 7), encoded: { base64: "UPDATED_JPEG", mediaType: "image/jpeg" }, winW: 100, winH: 50 };
    const obsA = makeObs("Win", [{ ref: "1", role: "Button", label: "Go", kind: "CLICK" }]);
    const obsB = makeObs("Win", [{ ref: "1", role: "Button", label: "Done", kind: "CLICK" }]);
    let combined = 0, observes = 0, shots = 0, turns = 0;
    const sent = [];
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Go", steps: 3, vision: "always", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: {
        observe: async () => { observes++; return obsA; },
        observeWithShot: async () => { combined++; return combined === 1 ? { obs: obsA, shot: shotA } : { obs: obsB, shot: shotB }; },
        shot: async () => { shots++; return shotA; },
        act: async () => "clicked Go",
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          sent.push(JSON.parse(req.body));
          turns++;
          if (turns === 1) return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "o1");
          return openaiToolReply([{ action: "done", summary: "ok", effect: "none" }], "o2");
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(combined, 2);
    assert.equal(observes, 0);
    assert.equal(shots, 0);
    const firstImg = sent[0].messages[1].content.find((p) => p.type === "image_url").image_url.url;
    assert.match(firstImg, /INIT_JPEG/);
    assert.match(JSON.stringify(sent[1]), /UPDATED_JPEG/);
  });

  test("observeWithShot returning no shot keeps obs and falls back to shot() without re-observing", async () => {
    const shotA = { image: makeSolid(4, 2, 1, 2, 3), encoded: { base64: "FALLBACK_JPEG", mediaType: "image/jpeg" }, winW: 100, winH: 50 };
    const obs = makeObs("Win", [{ ref: "1", role: "Button", label: "Go", kind: "CLICK" }]);
    let combined = 0, observes = 0, shots = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Go", steps: 2, vision: "always", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: {
        observeWithShot: async () => { combined++; return { obs, shot: null }; },
        observe: async () => { observes++; return obs; },
        shot: async () => { shots++; return shotA; },
        act: async () => "ok",
      },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async () => openaiToolReply([{ action: "done", summary: "ok", effect: "none" }], "d1"),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(combined, 1);
    assert.equal(observes, 0);
    assert.equal(shots, 1);
  });

  test("expect already present before the batch does not false-fire", async () => {
    const obs1 = makeObs("Docs", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }], ["Document saved"]);
    const obs2 = makeObs("Docs", [{ ref: "1", role: "Button", label: "Save", kind: "CLICK" }, { ref: "2", role: "Button", label: "Close", kind: "CLICK" }], ["Document saved"]);
    let obsN = 0, turns = 0;
    const res = await runAgent({
      provider: openaiProvider,
      o: { goal: "Save doc", steps: 4, vision: "never", values: [], allowRisky: false, dryRun: false, stream: false, effort: "none" },
      surface: "test",
      driver: { observe: async () => (obsN++ === 0 ? obs1 : obs2), act: async () => "clicked Save" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async () => {
          turns++;
          if (turns === 1) return openaiToolReply([{ action: "click", ref: "1", effect: "none" }], "e1", { expect: "Document saved" });
          return openaiToolReply([{ action: "done", summary: "from round 2", effect: "none" }], "e2");
        },
      },
    });
    assert.equal(turns, 2);
    assert.equal(res.rounds, 2);
    assert.equal(res.summary, "from round 2");
  });

  test("unrelated HTTP 400 invalid_request_error does not retry or disable effort/eager", async () => {
    const payloads = [];
    await assert.rejects(runAgent({
      provider: anthropicProvider,
      o: { goal: "Check", steps: 3, vision: "never", values: [], allowRisky: false, dryRun: false, effort: "low" },
      surface: "test",
      driver: { observe: async () => makeObs("Win", []), act: async () => "ok" },
      log: () => {},
      io: {
        sleepFn: noSleep,
        fetchFn: async (_u, req) => {
          payloads.push(JSON.parse(req.body));
          return { ok: false, status: 400, text: async () => '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: must be greater than 0"}}' };
        },
      },
    }), /HTTP 400/);
    assert.equal(payloads.length, 1);
    assert.deepEqual(payloads[0].output_config, { effort: "low" });
    assert.equal(payloads[0].tools[0].eager_input_streaming, true);
  });
});
