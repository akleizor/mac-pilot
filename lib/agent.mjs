// Model-agnostic multi-step Vision+AX batch loop behind `mac flow` (agent engine).
//
// Works with any OpenAI-compatible chat endpoint (OpenAI, Gemini, DeepSeek, OpenRouter,
// Ollama, corporate gateways via DECISION_URL) and native Anthropic Messages API (Claude).
// Zero SDK dependencies, zero hardcoded model literals.
//
// Key design properties:
// - Single `desktop` tool taking 1..8 ordered steps per model turn (AX refs AND 0..1000 coords)
// - Close-up `zoom` crop with patch-match staleness verification before returning crop
// - Local pixel-diff verification for coordinate clicks & scrolls (zero extra tokens)
// - Asymmetric effect risk gate: model declares `effect`, local rules cross-check resolved
//   labels + window text (model can escalate risk, never downgrade a locally risky control)
// - Secrets supplied via --value/--secret stay local: only their names are shown to the model
import { risky } from "./jev.mjs";
import { cropRegion, mapFromCrop, normToWindow, patchChanged, scrollMoved, toDataUrl, validZoomRegion } from "./image.mjs";

export const EFFECTS = ["none", "pay", "delete", "send", "move", "run", "agree"];
export const ACTIONS = ["click", "drag", "type", "key", "scroll", "menu", "wait", "zoom", "look", "done", "blocked"];
const MAX_STEPS_PER_BATCH = 8;
const MAX_ZOOMS = 3;
const MAX_REPAIRS_PER_ROUND = 2;
const STUCK_ROUNDS = 3;
const STALE_RE = /stale ref/;

const PROVIDERS = {
  anthropic: { api: "anthropic", url: "https://api.anthropic.com/v1/messages", env: ["ANTHROPIC_API_KEY"] },
  claude: { api: "anthropic", url: "https://api.anthropic.com/v1/messages", env: ["ANTHROPIC_API_KEY"] },
  gemini: { api: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  google: { api: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  deepseek: { api: "openai", url: "https://api.deepseek.com/v1/chat/completions", env: ["DEEPSEEK_API_KEY"] },
  openai: { api: "openai", url: "https://api.openai.com/v1/chat/completions", env: ["OPENAI_API_KEY"] },
  openrouter: { api: "openai", url: "https://openrouter.ai/api/v1/chat/completions", env: ["OPENROUTER_API_KEY"] },
};

const AUTO_ORDER = ["anthropic", "gemini", "deepseek", "openai", "openrouter"];

// Local risk patterns (English + Chinese), ordered most severe first.
const RISK_PATTERNS = [
  ["pay", /\b(pay|buy|purchase|checkout|check out|subscribe|donate|transfer|withdraw|place order|confirm payment|submit order)\b|付款|支付|購買|购买|結帳|结账|下單|下单|轉帳|转账|提現|提现|訂閱|订阅/i],
  ["delete", /\b(delete|remove|erase|trash|discard|uninstall|wipe|destroy|empty trash|clear all|reset|format|sign out|log out|logout|unsubscribe|shut down|restart)\b|刪除|删除|移除|清空|徹底刪除|彻底删除|重設|重置|登出|退出登入|註銷|注销|關機|关机/i],
  ["send", /\b(send|post|publish|submit|share|broadcast|tweet|reply all)\b|發送|发送|傳送|传送|發佈|发布|提交|分享/i],
  ["move", /\b(move to trash|move file|rename)\b|移至垃圾桶|移到廢紙簍|移到废纸篓/i],
  ["run", /\b(run script|execute|install|allow access)\b|執行腳本|执行脚本|安裝|安装/i],
  ["agree", /\b(i agree|accept terms|grant access|authorize|authorise)\b|同意條款|同意条款|授權|授权/i],
];

const CONFIRM_LABEL = /^(ok|yes|continue|confirm|allow|agree|i agree|accept|proceed|replace|submit|確定|确定|確認|确认|允許|允许|同意|繼續|继续)$/i;

export function localRiskOf(text) {
  if (!text) return null;
  for (const [effect, re] of RISK_PATTERNS) if (re.test(text)) return effect;
  if (risky(text)) return "delete";
  return null;
}

// assessEffect cross-checks the model's declared effect against the resolved control label
// and (for generic confirm buttons) the window title + visible context. Model can only
// escalate risk; it can never clear a locally detected risky control.
export function assessEffect(step, resolvedControl, windowText = "") {
  const label = resolvedControl?.label || step.path || "";
  const localLabel = localRiskOf(label);
  if (localLabel) return { risky: true, effect: localLabel, reason: `"${label}" looks like ${localLabel}` };
  if (label && CONFIRM_LABEL.test(label.trim())) {
    const winRisk = localRiskOf(windowText);
    if (winRisk) return { risky: true, effect: winRisk, reason: `"${label}" confirms a window that looks like ${winRisk}` };
  }
  if (step.action === "key" && /^(cmd|ctrl)\+(delete|backspace|q)$/i.test(step.combo || ""))
    return { risky: true, effect: "delete", reason: `key "${step.combo}" looks destructive` };
  if (step.effect && step.effect !== "none")
    return { risky: true, effect: step.effect, reason: `model marked step "${step.action}" as effect=${step.effect}` };
  return { risky: false, effect: "none", reason: "" };
}

export class InvalidPlanError extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint || message;
  }
}

export const DESKTOP_TOOL = {
  name: "desktop",
  description:
    `Perform 1-${MAX_STEPS_PER_BATCH} ordered desktop actions on the target macOS window in one call. ` +
    `Prefer AX/web "ref" (from listed controls) when available; use 0-1000 normalized window coordinates (x, y) for canvas/visual targets. ` +
    `Every step must declare "effect" honestly. Use "zoom" alone for a close-up of an unclear region (max ${MAX_ZOOMS} per run). ` +
    `Use "done" when the goal is visibly satisfied, or "blocked" if a human is required.`,
  parameters: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: MAX_STEPS_PER_BATCH,
        items: {
          type: "object",
          required: ["action", "effect"],
          properties: {
            action: { type: "string", enum: ACTIONS },
            effect: {
              type: "string",
              enum: EFFECTS,
              description: "none: normal navigation/reading/typing; pay/delete/send/move/run/agree: irreversible or external side effect.",
            },
            ref: { type: "string", description: "Control ref number from the current list (e.g. '12')." },
            x: { type: "number", minimum: 0, maximum: 1000 },
            y: { type: "number", minimum: 0, maximum: 1000 },
            to_x: { type: "number", minimum: 0, maximum: 1000 },
            to_y: { type: "number", minimum: 0, maximum: 1000 },
            w: { type: "number", minimum: 10, maximum: 500 },
            h: { type: "number", minimum: 10, maximum: 500 },
            button: { type: "string", enum: ["left", "right", "double"] },
            text: { type: "string", description: "Literal non-secret text to type." },
            value_name: { type: "string", description: "Name of a caller-supplied --value/--secret (never invent secret text)." },
            combo: { type: "string", description: "Key combo for action=key, e.g. return, escape, tab, cmd+k." },
            direction: { type: "string", enum: ["up", "down", "left", "right"] },
            lines: { type: "integer", minimum: 1, maximum: 50 },
            path: { type: "string", description: "Menu path for action=menu, e.g. 'File > New'." },
            ms: { type: "integer", minimum: 100, maximum: 5000 },
            summary: { type: "string", description: "Short summary for action=done." },
            reason: { type: "string", description: "Why human intervention is needed for action=blocked." },
          },
        },
      },
    },
  },
};

function normalizeEndpoint(base, api) {
  const trimmed = base.replace(/\/+$/, "");
  if (api === "anthropic") return /\/messages$/.test(trimmed) ? trimmed : `${trimmed}/v1/messages`;
  return /\/chat\/completions$/.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
}

// resolveProvider resolves transport, URL, API key and model with zero hardcoded model literals.
export function resolveProvider(opts = {}, env = process.env) {
  const model = opts.model || env.MAC_MODEL || env.DECISION_MODEL || "";
  if (!model) {
    throw new Error(
      "no model specified: pass --model MODEL or set MAC_MODEL / DECISION_MODEL (no model is hardcoded)",
    );
  }
  const explicitUrl = opts.url || env.DECISION_URL || env.MAC_BASE_URL || "";
  const rawName = (opts.provider || env.MAC_PROVIDER || "").toLowerCase();

  if (explicitUrl) {
    const api = rawName === "anthropic" || rawName === "claude" || /\/messages\/?$/.test(explicitUrl)
      ? "anthropic"
      : "openai";
    const providerKey = PROVIDERS[rawName]?.env?.map((k) => env[k]).find(Boolean) || "";
    const key = opts.key || env.DECISION_KEY || env.MAC_API_KEY || providerKey ||
      (api === "anthropic" ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY) || "";
    return { name: rawName || "custom", api, url: normalizeEndpoint(explicitUrl, api), key, model };
  }

  let name = rawName;
  if (!name) {
    name = AUTO_ORDER.find((id) => PROVIDERS[id].env.some((k) => env[k])) || "";
  }
  if (!name) {
    throw new Error(
      "no provider configured: set DECISION_URL (+ DECISION_MODEL), or set one of ANTHROPIC_API_KEY, GEMINI_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY (or pass --url / --provider)",
    );
  }
  const spec = PROVIDERS[name];
  if (!spec) {
    throw new Error(`unknown provider "${name}"; choose ${Object.keys(PROVIDERS).join(", ")} or pass --url`);
  }
  const key = opts.key || env.MAC_API_KEY || spec.env.map((k) => env[k]).find(Boolean) || "";
  if (!key) throw new Error(`provider "${name}" needs ${spec.env.join(" or ")}`);
  return { name, api: spec.api, url: spec.url, key, model };
}

export function hasAgentConfig(opts = {}, env = process.env) {
  if (opts.provider || opts.url || opts.model || opts.vision) return true;
  return Boolean(
    env.DECISION_URL || env.MAC_BASE_URL || env.MAC_PROVIDER ||
    env.ANTHROPIC_API_KEY || env.GEMINI_API_KEY || env.GOOGLE_API_KEY ||
    env.DEEPSEEK_API_KEY || env.OPENAI_API_KEY || env.OPENROUTER_API_KEY,
  );
}

// parseAgentArgs parses `mac flow` arguments including multi-provider & vision flags.
export function parseAgentArgs(argv, extraFlags = [], usage = "") {
  const o = {
    goal: "", steps: 15, minConf: 0.6, values: [], dryRun: false, allowRisky: false,
    strictValues: false, engine: "", provider: "", model: "", url: "", vision: "auto",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--steps") { o.steps = +next(); if (!Number.isInteger(o.steps) || o.steps < 1) throw new Error("--steps needs a positive integer"); }
    else if (a === "--min-conf") o.minConf = +next();
    else if (a === "--engine") { o.engine = next(); if (!["agent", "jev"].includes(o.engine)) throw new Error("--engine takes agent or jev"); }
    else if (a === "--provider") o.provider = next();
    else if (a === "--model") o.model = next();
    else if (a === "--url") o.url = next();
    else if (a === "--vision") { o.vision = next(); if (!["auto", "always", "never"].includes(o.vision)) throw new Error("--vision takes auto, always or never"); }
    else if (extraFlags.includes(a)) o[a.slice(2)] = next();
    else if (a === "--value" || a === "--secret") {
      const v = next(), k = v.indexOf("=");
      if (k < 1) throw new Error(`${a} wants NAME=TEXT`);
      o.values.push({ name: v.slice(0, k), text: v.slice(k + 1), secret: a === "--secret" });
    } else if (a === "--strict-values") o.strictValues = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--allow-risky") o.allowRisky = true;
    else if (a.startsWith("--")) throw new Error(`unknown flag "${a}"`);
    else if (o.goal) throw new Error(`one goal only; quote it (extra "${a}")`);
    else o.goal = a;
  }
  if (!o.goal) throw new Error(usage || "goal is required");
  return o;
}

// Keep only the newest `keep` images in the message list so token usage stays bounded.
export function pruneOldImages(messages, keep = 2) {
  let seen = 0;
  const out = new Array(messages.length);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m.images?.length) { out[i] = m; continue; }
    if (seen < keep) {
      seen++;
      out[i] = m;
    } else {
      out[i] = { ...m, images: [], text: `${m.text || ""}\n[earlier screenshot omitted]`.trim() };
    }
  }
  return out;
}

// Extract a desktop tool call from JSON-in-text when a model/gateway didn't emit tool_calls.
export function extractFallbackSteps(text) {
  if (typeof text !== "string") return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{"), end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(candidate.slice(start, end + 1));
    if (Array.isArray(obj?.steps)) return { steps: obj.steps };
    if (obj?.name === "desktop" && Array.isArray(obj?.arguments?.steps)) return { steps: obj.arguments.steps };
  } catch {}
  return null;
}

async function postJson(url, headers, body, { fetchFn = globalThis.fetch, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetchFn(url, { method: "POST", headers, body: JSON.stringify(body) });
    if ([429, 503, 529].includes(r.status) && attempt < 2) {
      await sleepFn(500 << attempt);
      continue;
    }
    if (!r.ok) {
      const detail = await r.text().catch(() => "");
      throw new Error(`model HTTP ${r.status}${detail ? `: ${detail.slice(0, 200)}` : ""}; no action executed`);
    }
    return await r.json();
  }
}

export async function callModel(provider, system, rawMessages, io = {}) {
  const messages = pruneOldImages(rawMessages, 2);
  if (provider.api === "anthropic") {
    const converted = [];
    for (const m of messages) {
      if (m.role === "user") {
        const blocks = [];
        for (const img of m.images || [])
          blocks.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.base64 } });
        if (m.text) blocks.push({ type: "text", text: m.text });
        converted.push({ role: "user", content: blocks });
      } else if (m.role === "assistant") {
        const blocks = [];
        if (m.text) blocks.push({ type: "text", text: m.text });
        if (m.toolCall) blocks.push({ type: "tool_use", id: m.toolCall.id, name: m.toolCall.name, input: m.toolCall.args });
        converted.push({ role: "assistant", content: blocks });
      } else if (m.role === "tool_result") {
        const content = [];
        for (const img of m.images || [])
          content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.base64 } });
        content.push({ type: "text", text: m.text || "ok" });
        converted.push({ role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content, ...(m.isError ? { is_error: true } : {}) }] });
      }
    }
    const headers = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(provider.key ? { "x-api-key": provider.key } : {}),
    };
    const data = await postJson(provider.url, headers, {
      model: provider.model,
      max_tokens: 1024,
      system,
      tools: [{ name: DESKTOP_TOOL.name, description: DESKTOP_TOOL.description, input_schema: DESKTOP_TOOL.parameters }],
      tool_choice: { type: "tool", name: DESKTOP_TOOL.name },
      messages: converted,
    }, io);
    const blocks = Array.isArray(data.content) ? data.content : [];
    const use = blocks.find((b) => b.type === "tool_use" && b.name === DESKTOP_TOOL.name);
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (use) return { toolCall: { id: use.id || "call_1", name: use.name, args: use.input }, text };
    const fb = extractFallbackSteps(text);
    if (fb) return { toolCall: { id: "fallback_1", name: DESKTOP_TOOL.name, args: fb }, text };
    return { toolCall: null, text };
  }

  // OpenAI-compatible /chat/completions (OpenAI, Gemini, DeepSeek, OpenRouter, Ollama, custom gateways).
  const converted = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "user") {
      if (m.images?.length) {
        const parts = m.images.map((img) => ({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.base64}` } }));
        if (m.text) parts.push({ type: "text", text: m.text });
        converted.push({ role: "user", content: parts });
      } else {
        converted.push({ role: "user", content: m.text || "" });
      }
    } else if (m.role === "assistant") {
      const msg = { role: "assistant", content: m.text || null };
      if (m.toolCall) {
        msg.tool_calls = [{
          id: m.toolCall.id,
          type: "function",
          function: { name: m.toolCall.name, arguments: JSON.stringify(m.toolCall.args) },
        }];
      }
      converted.push(msg);
    } else if (m.role === "tool_result") {
      // OpenAI tool messages accept string content; attach follow-up screenshots in a user turn right after.
      converted.push({ role: "tool", tool_call_id: m.toolCallId, content: m.text || "ok" });
      if (m.images?.length) {
        const parts = m.images.map((img) => ({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.base64}` } }));
        parts.push({ type: "text", text: m.imageNote || "Updated window screenshot." });
        converted.push({ role: "user", content: parts });
      }
    }
  }
  const headers = {
    "content-type": "application/json",
    ...(provider.key ? { authorization: `Bearer ${provider.key}` } : {}),
  };
  const data = await postJson(provider.url, headers, {
    model: provider.model,
    temperature: 0,
    tools: [{ type: "function", function: DESKTOP_TOOL }],
    tool_choice: "auto",
    messages: converted,
  }, io);
  const msg = data.choices?.[0]?.message || {};
  const tc = (msg.tool_calls || []).find((c) => c.function?.name === DESKTOP_TOOL.name);
  const text = typeof msg.content === "string" ? msg.content.trim() : "";
  if (tc) {
    let args;
    try { args = typeof tc.function.arguments === "string" ? JSON.parse(tc.function.arguments) : tc.function.arguments; }
    catch { throw new InvalidPlanError("malformed tool JSON", "Return valid JSON for desktop({ steps: [...] })."); }
    return { toolCall: { id: tc.id || "call_1", name: DESKTOP_TOOL.name, args }, text };
  }
  const fb = extractFallbackSteps(text);
  if (fb) return { toolCall: { id: "fallback_1", name: DESKTOP_TOOL.name, args: fb }, text };
  return { toolCall: null, text };
}

const normCoord = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1000;

// validateBatch validates every step in a model's proposed batch BEFORE any desktop action runs.
// Maps active close-up crop coordinates back to 0..1000 full-window coordinates.
export function validateBatch(args, { itemsByRef, valuesByName, strictValues, activeZoom, zoomCount, visionMode }) {
  if (!args || !Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > MAX_STEPS_PER_BATCH)
    throw new InvalidPlanError("invalid step count", `Provide 1 to ${MAX_STEPS_PER_BATCH} steps in desktop({ steps: [...] }).`);

  const steps = args.steps;
  const solo = new Set(["zoom", "look", "done", "blocked"]);
  if (steps.length > 1 && steps.some((s) => solo.has(s?.action)))
    throw new InvalidPlanError("solo action mixed with batch", "zoom, look, done and blocked must each be alone in steps.");

  if (activeZoom) {
    if (steps.length !== 1)
      throw new InvalidPlanError("multiple steps in close-up", "In a close-up, send ONE action at a point in the crop, or wait to return to full window.");
    const a = steps[0]?.action;
    if (a === "zoom")
      throw new InvalidPlanError("nested zoom", "Already in a close-up; act at one point in this image or wait to return to full window.");
    if (!["click", "drag", "scroll", "type", "wait", "done", "blocked"].includes(a))
      throw new InvalidPlanError("unsupported close-up action", "In a close-up, use click/drag/scroll/type at a point, or wait to return to full window.");
  }

  const normalized = [];
  for (let i = 0; i < steps.length; i++) {
    const raw = steps[i];
    if (!raw || typeof raw !== "object") throw new InvalidPlanError(`step ${i + 1} is not an object`);
    const { action, effect } = raw;
    if (!ACTIONS.includes(action))
      throw new InvalidPlanError(`unknown action "${action}"`, `Use one of: ${ACTIONS.join(", ")}.`);
    if (!EFFECTS.includes(effect))
      throw new InvalidPlanError(`invalid effect "${effect}"`, `Give every step an effect from: ${EFFECTS.join(", ")}.`);
    if (solo.has(action) && effect !== "none")
      throw new InvalidPlanError(`${action} requires effect="none"`, `Use effect="none" for ${action}.`);

    const s = { ...raw };
    if (s.ref !== undefined) s.ref = String(s.ref).replace(/^@/, "");

    const mapPt = (x, y) => activeZoom ? mapFromCrop({ x, y }, activeZoom.region) : { x, y };

    if (action === "click") {
      if (s.ref && !activeZoom) {
        if (!itemsByRef.has(s.ref))
          throw new InvalidPlanError(`unknown ref "${s.ref}"`, "Pick a ref from the current control list, or use x and y (0-1000).");
      } else if (normCoord(s.x) && normCoord(s.y)) {
        const pt = mapPt(s.x, s.y);
        s.x = pt.x; s.y = pt.y; delete s.ref;
      } else {
        throw new InvalidPlanError("click needs ref or x,y", "Provide ref from the control list, or x and y in 0-1000.");
      }
      if (s.button && !["left", "right", "double"].includes(s.button))
        throw new InvalidPlanError(`invalid button "${s.button}"`, "button must be left, right or double.");
    } else if (action === "drag") {
      if (![s.x, s.y, s.to_x, s.to_y].every(normCoord))
        throw new InvalidPlanError("drag needs x,y,to_x,to_y in 0-1000", "Give x, y, to_x, to_y between 0 and 1000.");
      const p1 = mapPt(s.x, s.y), p2 = mapPt(s.to_x, s.to_y);
      s.x = p1.x; s.y = p1.y; s.to_x = p2.x; s.to_y = p2.y;
    } else if (action === "type") {
      if (s.ref && !activeZoom) {
        if (!itemsByRef.has(s.ref))
          throw new InvalidPlanError(`unknown ref "${s.ref}"`, "Pick a ref from the current control list, or use x and y.");
      } else if (s.x !== undefined || s.y !== undefined) {
        if (!normCoord(s.x) || !normCoord(s.y))
          throw new InvalidPlanError("type coordinates out of range", "Give x and y between 0 and 1000.");
        const pt = mapPt(s.x, s.y);
        s.x = pt.x; s.y = pt.y; delete s.ref;
      }
      if (s.value_name) {
        if (!valuesByName.has(s.value_name))
          throw new InvalidPlanError(`unknown value_name "${s.value_name}"`, `Use one of: ${[...valuesByName.keys()].join(", ") || "(none supplied)"}.`);
        s.resolvedText = valuesByName.get(s.value_name).text;
      } else if (typeof s.text === "string" && s.text.length > 0) {
        if (strictValues)
          throw new InvalidPlanError("literal typing disabled (--strict-values)", "Pick a caller-supplied value_name.");
        s.resolvedText = s.text;
      } else {
        throw new InvalidPlanError("type needs value_name or text", "Provide value_name (for supplied values) or non-empty text.");
      }
    } else if (action === "key") {
      if (typeof s.combo !== "string" || !s.combo.trim())
        throw new InvalidPlanError("key needs combo", "Provide a key combo such as return, escape, tab or cmd+k.");
    } else if (action === "scroll") {
      if (!["up", "down", "left", "right"].includes(s.direction))
        throw new InvalidPlanError("scroll needs direction", "direction must be up, down, left or right.");
      if (s.ref && !activeZoom && !itemsByRef.has(s.ref))
        throw new InvalidPlanError(`unknown ref "${s.ref}"`, "Pick a valid ref or omit ref to scroll the window.");
      if (s.x !== undefined || s.y !== undefined) {
        if (!normCoord(s.x) || !normCoord(s.y)) throw new InvalidPlanError("scroll coords out of range");
        const pt = mapPt(s.x, s.y);
        s.x = pt.x; s.y = pt.y;
      }
      s.lines = Number.isInteger(s.lines) && s.lines >= 1 && s.lines <= 50 ? s.lines : 5;
    } else if (action === "menu") {
      if (typeof s.path !== "string" || !s.path.trim())
        throw new InvalidPlanError("menu needs path", 'Provide a menu path like "File > New".');
    } else if (action === "wait") {
      s.ms = Number.isFinite(s.ms) ? Math.max(100, Math.min(5000, Math.round(s.ms))) : 500;
    } else if (action === "zoom") {
      if (visionMode === "never")
        throw new InvalidPlanError("zoom disabled (--vision never)", "Use AX refs only; visual capture is disabled.");
      if (zoomCount >= MAX_ZOOMS)
        throw new InvalidPlanError("close-up budget used up", `At most ${MAX_ZOOMS} close-ups per run; decide from the full window.`);
      const box = { x: Math.round(s.x), y: Math.round(s.y), w: Math.round(s.w), h: Math.round(s.h) };
      if (!validZoomRegion(box))
        throw new InvalidPlanError("invalid zoom box", "Give integer x,y >= 0, 10 <= w,h <= 500, x+w <= 1000, y+h <= 1000.");
      s.box = box;
    } else if (action === "look") {
      if (visionMode === "never")
        throw new InvalidPlanError("look disabled (--vision never)", "Use AX refs only; visual capture is disabled.");
    }
    normalized.push(s);
  }
  return normalized;
}

function formatSurface(obs, values, hasImage) {
  const lines = [`App: ${obs.where.app} | Window: "${obs.where.window}"`];
  if (obs.items.length) {
    lines.push("Controls:");
    for (const it of obs.items) {
      const val = it.value ? ` = "${it.value}"` : "";
      const st = it.state ? ` (${it.state})` : "";
      const sel = it.selected ? " (selected)" : "";
      lines.push(`  @${it.ref} [${it.role}/${it.kind}] "${it.label}"${val}${st}${sel}`);
    }
  } else {
    lines.push("Controls: (none — empty AX tree; act with 0-1000 coordinates on the screenshot)");
  }
  if (obs.context?.length) lines.push("Visible text: " + obs.context.slice(0, 30).join(" | "));
  if (values.length) lines.push("Supplied value names (use value_name, never invent values): " + values.map((v) => v.name).join(", "));
  if (hasImage) lines.push("Screenshot attached (coordinates are 0-1000 across this window image).");
  return lines.join("\n");
}

function buildSystemPrompt(surface, goal) {
  return [
    `You drive a ${surface} in the background toward the user's goal using the desktop tool.`,
    `Goal: ${goal}`,
    `Rules:`,
    `1. Chain 1-${MAX_STEPS_PER_BATCH} logical steps in one desktop() call when safe (e.g., focus/type/return), then inspect the updated state before the next batch.`,
    `2. Prefer control "ref" from the listed controls when available; use 0-1000 normalized window coordinates (x, y) for canvases, charts, or controls absent from the AX list.`,
    `3. If a small visual target is unclear, call zoom alone with {x,y,w,h} to inspect a close-up first (max ${MAX_ZOOMS} per run). Never guess coordinates.`,
    `4. Label every step's "effect" accurately (none, pay, delete, send, move, run, agree). Never downplay irreversible or external actions.`,
    `5. If a click or scroll reports no visible change, do not blindly repeat it — inspect the surface and try a different target or strategy.`,
    `6. Call done only when the surface visibly confirms the goal is satisfied. Call blocked if a captcha, login, permission prompt, or irreversible confirmation requires a person.`,
  ].join("\n");
}

function describeStep(s, itemsByRef) {
  const it = s.ref ? itemsByRef.get(s.ref) : null;
  if (s.action === "click") return it ? `click @${it.ref} "${it.label}"` : `click (${Math.round(s.x)},${Math.round(s.y)})`;
  if (s.action === "drag") return `drag (${Math.round(s.x)},${Math.round(s.y)})->(${Math.round(s.to_x)},${Math.round(s.to_y)})`;
  if (s.action === "type") return `type ${s.value_name ? `value=${s.value_name}` : `"${s.resolvedText.slice(0, 24)}"`}${it ? ` -> @${it.ref}` : ""}`;
  if (s.action === "key") return `key ${s.combo}`;
  if (s.action === "scroll") return `scroll ${s.direction} x${s.lines}`;
  if (s.action === "menu") return `menu "${s.path}"`;
  if (s.action === "wait") return `wait ${s.ms}ms`;
  return s.action;
}

// runAgent drives the multi-step Vision+AX batch loop until `done`, stopping safely on
// risky actions, `blocked`, stuck surfaces or budget exhaustion.
export async function runAgent({
  provider,
  o,
  surface,
  driver,
  log = console.log,
  io = {},
}) {
  const start = Date.now();
  const secs = () => ((Date.now() - start) / 1000).toFixed(1);
  const sleepFn = io.sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const valuesByName = new Map((o.values || []).map((v) => [v.name, v]));
  const system = buildSystemPrompt(surface, o.goal);

  let obs = await driver.observe();
  let lastShot = null;
  let visualActive = o.vision === "always" || (o.vision === "auto" && obs.items.length === 0);
  let activeZoom = null;
  let zoomCount = 0;
  let totalActions = 0;
  let stuckStreak = 0;

  const takeShot = async (required) => {
    if (o.vision === "never" || !driver.shot) return null;
    try { return await driver.shot(); }
    catch (e) {
      if (required) throw e;
      log(`   warning: screenshot unavailable (${e.message}); continuing with AX only`);
      return null;
    }
  };

  if (visualActive) lastShot = await takeShot(o.vision === "always");
  const initImages = lastShot ? [toDataUrl(lastShot.image)] : [];
  const messages = [{ role: "user", text: formatSurface(obs, o.values || [], initImages.length > 0), images: initImages }];

  for (let round = 1; round <= o.steps; round++) {
    const itemsByRef = new Map(obs.items.map((it) => [String(it.ref), it]));
    const windowText = [obs.where.window, ...(obs.context || []), ...obs.items.map((it) => it.label)].join(" ");

    let steps = null, toolCall = null, assistantText = "";
    for (let repair = 0; repair <= MAX_REPAIRS_PER_ROUND; repair++) {
      const t0 = Date.now();
      const res = await callModel(provider, system, messages, io);
      const ms = Date.now() - t0;
      assistantText = res.text || "";
      if (!res.toolCall) {
        if (repair < MAX_REPAIRS_PER_ROUND) {
          messages.push({ role: "assistant", text: assistantText });
          messages.push({ role: "user", text: "Use the desktop tool with 1-8 steps, or action='done'/'blocked'." });
          continue;
        }
        throw new Error(`model did not call desktop tool (${assistantText.slice(0, 120) || "empty reply"}) after ${totalActions} action(s), ${secs()}s`);
      }
      toolCall = res.toolCall;
      try {
        steps = validateBatch(toolCall.args, {
          itemsByRef, valuesByName, strictValues: !!o.strictValues,
          activeZoom, zoomCount, visionMode: o.vision,
        });
        log(`${String(round).padStart(2)} ${provider.name} ${String(ms).padStart(4)}ms  ${steps.map((s) => describeStep(s, itemsByRef)).join(" -> ")}`);
        break;
      } catch (e) {
        if (!(e instanceof InvalidPlanError) || repair >= MAX_REPAIRS_PER_ROUND) throw e;
        messages.push({ role: "assistant", text: assistantText, toolCall });
        messages.push({ role: "tool_result", toolCallId: toolCall.id, isError: true, text: `Invalid plan: ${e.hint}` });
      }
    }

    messages.push({ role: "assistant", text: assistantText, toolCall });

    const solo = steps[0];
    if (solo.action === "done") {
      const summary = solo.summary ? ` — ${solo.summary}` : "";
      log(`done: ${totalActions} action(s) in ${secs()}s — ${JSON.stringify(obs.where)}${summary} (verify independently)`);
      return { ok: true, actions: totalActions, rounds: round, where: obs.where, summary: solo.summary || "" };
    }
    if (solo.action === "blocked") {
      throw new Error(`blocked: ${solo.reason || "human input required"} after ${totalActions} action(s), ${secs()}s`);
    }

    // Read-only `look`: attach a fresh full-window screenshot.
    if (solo.action === "look") {
      visualActive = true;
      activeZoom = null;
      lastShot = await takeShot(true);
      const img = toDataUrl(lastShot.image);
      messages.push({
        role: "tool_result",
        toolCallId: toolCall.id,
        text: formatSurface(obs, o.values || [], true),
        images: [img],
        imageNote: "Fresh full-window screenshot (0-1000 coordinates).",
      });
      continue;
    }

    // Read-only `zoom`: capture fresh window, verify target region didn't drift, return close-up crop.
    if (solo.action === "zoom") {
      visualActive = true;
      const fresh = await takeShot(true);
      if (lastShot && patchChanged(lastShot.image, fresh.image, solo.box).changed) {
        lastShot = fresh;
        activeZoom = null;
        const img = toDataUrl(fresh.image);
        messages.push({
          role: "tool_result",
          toolCallId: toolCall.id,
          text: "Target region changed while deciding; returning the fresh full window instead. Decide again using full-screen 0-1000 coordinates.",
          images: [img],
          imageNote: "Fresh full-window screenshot (0-1000 coordinates).",
        });
        continue;
      }
      lastShot = fresh;
      const { image: cropped, region } = cropRegion(fresh.image, solo.box);
      zoomCount++;
      activeZoom = { region, baseShot: fresh };
      const img = toDataUrl(cropped, 1440);
      messages.push({
        role: "tool_result",
        toolCallId: toolCall.id,
        text: `Close-up (${zoomCount}/${MAX_ZOOMS}). Use 0-1000 coordinates across THIS cropped image only. Send ONE action at a point in this image, or wait to return to full window.`,
        images: [img],
        imageNote: "Close-up crop (0-1000 within this crop only).",
      });
      continue;
    }

    // Effect risk gate: check EVERY step in the batch BEFORE executing step 1.
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const resolved = s.ref ? itemsByRef.get(s.ref) : null;
      const risk = assessEffect(s, resolved, windowText);
      if (risk.risky && !o.allowRisky) {
        throw new Error(`risky step ${i + 1} (${risk.reason}); nothing executed — rerun with --allow-risky if intended`);
      }
    }

    if (o.dryRun) {
      log("dry run: nothing executed");
      return { ok: true, dryRun: true, actions: 0, rounds: round, proposed: steps, where: obs.where };
    }

    // Clear close-up state once the close-up's single action is dispatched.
    activeZoom = null;

    // Ensure we have window dimensions if any step uses normalized coordinates.
    const needsCoords = steps.some((s) => s.x !== undefined || s.to_x !== undefined);
    if (needsCoords && !lastShot) lastShot = await takeShot(true);
    const beforeShot = lastShot;

    const outcomes = [];
    let staleHit = null;
    let lastCoordPt = null;
    let lastScroll = null;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.action === "wait") {
        await sleepFn(s.ms);
        outcomes.push(`waited ${s.ms}ms`);
        continue;
      }
      const target = s.ref ? itemsByRef.get(s.ref) : null;
      const px = s.x !== undefined ? normToWindow({ x: s.x, y: s.y }, lastShot) : null;
      const toPx = s.to_x !== undefined ? normToWindow({ x: s.to_x, y: s.to_y }, lastShot) : null;
      try {
        const desc = await driver.act(s, { target, px, toPx });
        totalActions++;
        outcomes.push(desc || describeStep(s, itemsByRef));
        if (s.action === "click" && s.x !== undefined) lastCoordPt = { x: s.x, y: s.y };
        if (s.action === "drag") lastCoordPt = { x: s.to_x, y: s.to_y };
        if (s.action === "scroll") lastScroll = { x: s.x ?? 500, y: s.y ?? 500, direction: s.direction };
      } catch (e) {
        if (STALE_RE.test(e.message)) {
          staleHit = `step ${i + 1} refused (${e.message}): remaining steps skipped; re-observed fresh state`;
          break;
        }
        throw e;
      }
    }

    const nextObs = await driver.observe(obs.sig);
    const axChanged = nextObs.sig !== obs.sig;
    if (o.vision === "auto" && nextObs.items.length === 0) visualActive = true;

    let nextShot = null;
    if (visualActive || beforeShot) nextShot = await takeShot(o.vision === "always");

    // Local pixel verification (zero extra tokens).
    let pixelNote = "";
    let pixelChanged = false;
    if (beforeShot && nextShot) {
      if (lastScroll) {
        const sv = scrollMoved(beforeShot.image, nextShot.image, lastScroll);
        if (sv.moved === true) { pixelChanged = true; pixelNote = `Visual check: scroll verified (shifted ${Math.abs(sv.shift)}px).`; }
        else if (sv.moved === false) { pixelNote = "Visual check: no scroll motion detected; try another scroll area or check scroll boundary."; }
        else { pixelChanged = true; pixelNote = "Visual check: window content changed substantially after scroll."; }
      } else if (lastCoordPt) {
        const pv = patchChanged(beforeShot.image, nextShot.image, lastCoordPt);
        if (pv.changed) { pixelChanged = true; pixelNote = "Visual check: visible change near target."; }
        else { pixelNote = "Visual check: no visible change near click target; inspect before repeating."; }
      } else {
        pixelChanged = patchChanged(beforeShot.image, nextShot.image).changed;
      }
    }

    const anyChange = axChanged || pixelChanged || Boolean(staleHit);
    const onlyWaited = steps.every((s) => s.action === "wait");
    stuckStreak = (!onlyWaited && !anyChange) ? stuckStreak + 1 : 0;

    obs = nextObs;
    if (nextShot) lastShot = nextShot;

    if (stuckStreak >= STUCK_ROUNDS) {
      throw new Error(`the last ${STUCK_ROUNDS} rounds produced no visible or AX change after ${totalActions} action(s), ${secs()}s`);
    }

    const resultLines = [
      `Executed: ${outcomes.join("; ") || "(none)"}`,
      ...(staleHit ? [staleHit] : []),
      ...(pixelNote ? [pixelNote] : []),
      "",
      formatSurface(obs, o.values || [], Boolean(nextShot)),
    ];
    const imgs = nextShot ? [toDataUrl(nextShot.image)] : [];
    messages.push({
      role: "tool_result",
      toolCallId: toolCall.id,
      text: resultLines.join("\n"),
      images: imgs,
      imageNote: "Updated full-window screenshot (0-1000 coordinates).",
    });
  }

  throw new Error(`step budget (${o.steps}) used up without done after ${totalActions} action(s), ${secs()}s`);
}
