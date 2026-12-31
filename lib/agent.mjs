// Model-agnostic multi-step Vision+AX batch loop behind `macpilot flow` (agent engine).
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
import { setTimeout as delay } from "node:timers/promises";
import { CONFIRM, STALE, normalizeEndpoint, parseArgs, postJson, risky, windowText } from "./jev.mjs";
import { cropRegion, IMAGE_MAX_EDGE, mapFromCrop, normToWindow, patchChanged, scrollMoved, toDataUrl, validZoomRegion } from "./image.mjs";
import { streamAnthropic, streamOpenAI } from "./stream.mjs";

const EFFECTS = ["none", "pay", "delete", "send", "move", "run", "agree"];
const ACTIONS = ["click", "drag", "type", "fill", "key", "scroll", "menu", "zoom", "look", "done", "blocked"];
const SOLO_ACTIONS = new Set(["zoom", "look", "done", "blocked"]);
const EFFORTS = ["low", "medium", "high", "none"];
const EFFORT_ORDER = ["low", "medium", "high"];
const MODAL_NOTIFICATIONS = new Set(["AXSheetCreated", "AXDrawerCreated", "AXWindowCreated", "AXFocusedWindowChanged"]);
const RECOVERABLE_ACT_ERR = new RegExp(`${STALE.source}|nothing matches|ambiguous|matches \\d+ controls|no longer names|not found`, "i");
const MAX_STEPS_PER_BATCH = 8;
const MAX_FILL_FIELDS = 10;
const MAX_ZOOMS = 3;
const MAX_REPAIRS_PER_ROUND = 2;
const STUCK_ROUNDS = 3;
const MAX_WATCH_ABORTS = 2;
const IMAGE_COMPACT_HIGH_WATER = 3;
const IMAGE_COMPACT_KEEP = 1;
const IMAGE_COMPACT_KEEP_ZOOM = 2;

// Single canonical provider table (order = auto-detection precedence).
const PROVIDERS = [
  { name: "anthropic", aliases: ["claude"], api: "anthropic", url: "https://api.anthropic.com/v1/messages", env: ["ANTHROPIC_API_KEY"] },
  { name: "gemini", aliases: ["google"], api: "openai", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  { name: "deepseek", aliases: [], api: "openai", url: "https://api.deepseek.com/v1/chat/completions", env: ["DEEPSEEK_API_KEY"] },
  { name: "openai", aliases: [], api: "openai", url: "https://api.openai.com/v1/chat/completions", env: ["OPENAI_API_KEY"] },
  { name: "openrouter", aliases: [], api: "openai", url: "https://openrouter.ai/api/v1/chat/completions", env: ["OPENROUTER_API_KEY"] },
];

const lookupProvider = (id) => PROVIDERS.find((p) => p.name === id || p.aliases.includes(id)) || null;
const ALL_PROVIDER_ENVS = PROVIDERS.flatMap((p) => p.env);

// Local risk patterns (English + Chinese), ordered most severe first.
const RISK_PATTERNS = [
  ["pay", /\b(pay|buy|purchase|checkout|check out|subscribe|donate|transfer|withdraw|place order|confirm payment|submit order)\b|付款|支付|購買|购买|結帳|结账|下單|下单|轉帳|转账|提現|提现|訂閱|订阅/i],
  ["delete", /\b(delete|remove|erase|trash|discard|uninstall|wipe|destroy|empty trash|clear all|reset|format|sign out|log out|logout|unsubscribe|shut down|restart)\b|刪除|删除|移除|清空|徹底刪除|彻底删除|重設|重置|登出|退出登入|註銷|注销|關機|关机/i],
  ["send", /\b(send|post|publish|submit|share|broadcast|tweet|reply all)\b|發送|发送|傳送|传送|發佈|发布|提交|分享/i],
  ["move", /\b(move to trash|move file|rename)\b|移至垃圾桶|移到廢紙簍|移到废纸篓/i],
  ["run", /\b(run script|execute|install|allow access)\b|執行腳本|执行脚本|安裝|安装/i],
  ["agree", /\b(i agree|accept terms|grant access|authorize|authorise)\b|同意條款|同意条款|授權|授权/i],
];

function localRiskOf(text) {
  if (!text) return null;
  for (const [effect, re] of RISK_PATTERNS) if (re.test(text)) return effect;
  if (risky(text)) return "delete";
  return null;
}

// assessEffect cross-checks the model's declared effect against the resolved control label
// and (for generic confirm buttons) the window title + visible context. Model can only
// escalate risk; it can never clear a locally detected risky control.
export function assessEffect(step, resolvedControl, winText = "", itemsByRef = null) {
  const labels = [];
  if (step.action === "fill" && Array.isArray(step.fields)) {
    for (const f of step.fields) {
      const targetLabel = (f.ref && itemsByRef?.get(f.ref)?.label) || f.label || "";
      if (targetLabel) labels.push(targetLabel);
    }
  } else {
    const label = resolvedControl?.label || step.label || step.path || "";
    if (label) labels.push(label);
  }
  for (const label of labels) {
    const localLabel = localRiskOf(label);
    if (localLabel) return { risky: true, effect: localLabel, reason: `"${label}" looks like ${localLabel}` };
    if (CONFIRM.test(label.trim())) {
      const winRisk = localRiskOf(winText);
      if (winRisk) return { risky: true, effect: winRisk, reason: `"${label}" confirms a window that looks like ${winRisk}` };
    }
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
    `Run 1-${MAX_STEPS_PER_BATCH} ordered desktop actions on the target window. Prefer "ref" (listed controls); "label" resolves live in dialogs/menus opened by an earlier step in the same batch; "fill" sets multiple fields; 0-1000 normalized (x, y) for canvas/visual targets. Declare "effect" honestly. "zoom" alone for an unclear-region close-up (max ${MAX_ZOOMS}/run); "done" when visibly satisfied, "blocked" if a human is required.`,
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
              description: "none: navigation/reading/typing; pay/delete/send/move/run/agree: irreversible/external.",
            },
            ref: { type: "string", description: "Listed control ref (e.g. '12')." },
            label: { type: "string", description: "Visible label resolved live (e.g. controls in sheets/dialogs opened by an earlier step)." },
            fields: {
              type: "array",
              minItems: 1,
              maxItems: MAX_FILL_FIELDS,
              description: "action=fill fields (each: ref or label + text or value_name).",
              items: {
                type: "object",
                properties: {
                  ref: { type: "string" },
                  label: { type: "string" },
                  text: { type: "string" },
                  value_name: { type: "string" },
                },
              },
            },
            x: { type: "number", minimum: 0, maximum: 1000 },
            y: { type: "number", minimum: 0, maximum: 1000 },
            to_x: { type: "number", minimum: 0, maximum: 1000 },
            to_y: { type: "number", minimum: 0, maximum: 1000 },
            w: { type: "number", minimum: 10, maximum: 500 },
            h: { type: "number", minimum: 10, maximum: 500 },
            button: { type: "string", enum: ["left", "right", "double"] },
            text: { type: "string", description: "Literal non-secret text to type." },
            value_name: { type: "string", description: "Caller-supplied --value/--password (never invent secret text)." },
            combo: { type: "string", description: "action=key combo (e.g. return, escape, tab, cmd+k)." },
            direction: { type: "string", enum: ["up", "down", "left", "right"] },
            lines: { type: "integer", minimum: 1, maximum: 50 },
            path: { type: "string", description: "action=menu path (e.g. 'File > New')." },
            summary: { type: "string", description: "action=done summary." },
            reason: { type: "string", description: "action=blocked: why a human is needed." },
          },
        },
      },
      expect: { type: "string", description: "Optional distinctive post-action text/title confirming goal completion; verified locally to skip an extra round." },
    },
  },
};

// resolveProvider resolves transport, URL, API key and model with zero hardcoded model literals.
// MACPILOT_FLOW_* env vars let the inner GUI agent use a dedicated fast model decoupled from the outer agent.
export function resolveProvider(opts = {}, env = process.env) {
  const model = opts.model || env.MACPILOT_FLOW_MODEL || env.MACPILOT_MODEL || env.DECISION_MODEL || "";
  if (!model) {
    throw new Error(
      "no model specified: pass --model MODEL or set MACPILOT_FLOW_MODEL (no model is hardcoded).\n" +
      "  example: export MACPILOT_FLOW_PROVIDER=gemini MACPILOT_FLOW_MODEL=<model-id> GEMINI_API_KEY=<key>\n" +
      "  gateway: export MACPILOT_FLOW_URL=https://gateway.example/v1 MACPILOT_FLOW_MODEL=<model-id> MACPILOT_FLOW_API_KEY=<key>\n" +
      "  help:    macpilot flow --help",
    );
  }
  const explicitUrl = opts.url || env.MACPILOT_FLOW_URL || env.DECISION_URL || env.MACPILOT_BASE_URL || "";
  const rawName = (opts.provider || env.MACPILOT_FLOW_PROVIDER || env.MACPILOT_PROVIDER || "").toLowerCase();
  const namedSpec = rawName ? lookupProvider(rawName) : null;

  if (explicitUrl) {
    const api = namedSpec?.api === "anthropic" || /\/messages\/?$/.test(explicitUrl) ? "anthropic" : "openai";
    const providerKey = namedSpec?.env.map((k) => env[k]).find(Boolean) || "";
    const key = opts.key || env.MACPILOT_FLOW_API_KEY || env.DECISION_KEY || env.MACPILOT_API_KEY || providerKey ||
      (api === "anthropic" ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY) || "";
    return { name: rawName || "custom", api, url: normalizeEndpoint(explicitUrl, api), key, model };
  }

  const spec = rawName ? namedSpec : PROVIDERS.find((p) => p.env.some((k) => env[k])) || null;
  if (!spec) {
    if (rawName) {
      const names = PROVIDERS.flatMap((p) => [p.name, ...p.aliases]).join(", ");
      throw new Error(`unknown provider "${rawName}"; choose ${names} or pass --url (see: macpilot flow --help)`);
    }
    throw new Error(
      `no provider configured: pass --provider / --url or set MACPILOT_FLOW_URL or one of ${ALL_PROVIDER_ENVS.join(", ")}.\n` +
      `  example: export MACPILOT_FLOW_PROVIDER=anthropic MACPILOT_FLOW_MODEL=<model-id> ANTHROPIC_API_KEY=<key>\n` +
      `  local:   macpilot flow --app Notes --url http://127.0.0.1:11434/v1 --model <model-id> "GOAL"\n` +
      `  help:    macpilot flow --help`,
    );
  }
  const key = opts.key || env.MACPILOT_FLOW_API_KEY || env.MACPILOT_API_KEY || spec.env.map((k) => env[k]).find(Boolean) || "";
  if (!key) throw new Error(`provider "${rawName || spec.name}" needs ${spec.env.join(" or ")}`);
  return { name: rawName || spec.name, api: spec.api, url: spec.url, key, model };
}

export function hasAgentConfig(opts = {}, env = process.env) {
  if (opts.provider || opts.url || opts.model || (opts.vision && opts.vision !== "auto")) return true;
  return Boolean(
    env.MACPILOT_FLOW_URL || env.MACPILOT_FLOW_PROVIDER || env.MACPILOT_FLOW_MODEL ||
    env.DECISION_URL || env.MACPILOT_BASE_URL || env.MACPILOT_PROVIDER ||
    ALL_PROVIDER_ENVS.some((k) => env[k]),
  );
}

// resolveEngine chooses between the multi-step Vision+AX agent and legacy Jev single-step loop.
export function resolveEngine(o = {}, env = process.env) {
  if (o.engine === "agent" || o.engine === "jev") return o.engine;
  if (o.provider || o.model || o.url || (o.vision && o.vision !== "auto") || env.MACPILOT_FLOW_URL || env.MACPILOT_FLOW_MODEL || env.DECISION_URL) return "agent";
  if (!env.TYPESAFE_API_KEY && !env.TYPESAFE_URL && hasAgentConfig(o, env)) return "agent";
  return "jev";
}

// effectiveEffort defaults the inner hand-eye agent to low effort and auto-escalates one notch
// when recovering from a repair, stuck surface, or close-up zoom.
export function effectiveEffort(baseEffort = "low", { repair = 0, stuckStreak = 0, activeZoom = false } = {}) {
  if (!baseEffort || baseEffort === "none") return null;
  const idx = EFFORT_ORDER.indexOf(baseEffort);
  if (idx < 0) return null;
  return repair > 0 || stuckStreak >= 1 || activeZoom
    ? EFFORT_ORDER[Math.min(idx + 1, EFFORT_ORDER.length - 1)]
    : baseEffort;
}

const isEffortRejected = (err) =>
  /HTTP 400\b.*(output_config|reasoning_effort|effort|temperature|extra_forbidden|Extra inputs are not permitted)/i.test(err?.message || "");

const isEagerStreamingRejected = (err) =>
  /HTTP 400\b.*(eager_input_streaming|extra_forbidden|Extra inputs are not permitted)/i.test(err?.message || "");

// parseAgentArgs extends jev.mjs's parseArgs with multi-provider, effort, vision & streaming flags.
export function parseAgentArgs(argv, extraFlags = [], usage = "", env = process.env) {
  const o = parseArgs(
    argv,
    [...extraFlags, "--engine", "--provider", "--model", "--url", "--vision", "--effort", "--until"],
    usage || "goal is required",
    ["--strict-values", "--no-stream", "--no-watch"],
  );
  o.engine = o.engine || "";
  o.provider = o.provider || "";
  o.model = o.model || "";
  o.url = o.url || "";
  o.until = o.until || "";
  o.vision = o.vision || "auto";
  const rawEffort = (o.effort || env.MACPILOT_FLOW_EFFORT || "low").toLowerCase();
  o.effort = rawEffort === "off" ? "none" : rawEffort;
  o.strictValues = Boolean(o["strict-values"]);
  o.stream = !o["no-stream"];
  o.watch = !o["no-watch"];
  delete o["strict-values"];
  delete o["no-stream"];
  delete o["no-watch"];
  if (o.engine && !["agent", "jev"].includes(o.engine)) throw new Error("--engine takes agent or jev");
  if (!["auto", "always", "never"].includes(o.vision)) throw new Error("--vision takes auto, always or never");
  if (!EFFORTS.includes(o.effort)) throw new Error(`--effort takes ${EFFORTS.join(", ")} (or off)`);
  return o;
}

// Keep only the newest `keep` images in the message list so token usage stays bounded.
export function pruneOldImages(messages, keep = IMAGE_COMPACT_KEEP) {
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

// Preserve strictly append-only message prefixes for KV-cache hits across rounds,
// compacting old screenshots in-place only once the high-water mark is exceeded.
// Keeps the latest full-window image, plus one more while a close-up zoom is active.
export function compactMessagesForCache(messages, { highWater = IMAGE_COMPACT_HIGH_WATER, keep = IMAGE_COMPACT_KEEP, activeZoom = false } = {}) {
  let count = 0;
  for (const m of messages) if (m.images?.length) count++;
  if (count <= highWater) return false;
  const pruned = pruneOldImages(messages, activeZoom ? Math.max(keep, IMAGE_COMPACT_KEEP_ZOOM) : keep);
  for (let i = 0; i < messages.length; i++) messages[i] = pruned[i];
  return true;
}

const shotToImg = (shot) => shot ? (shot.encoded || toDataUrl(shot.image)) : null;

// Extract a desktop tool call from JSON-in-text when a model/gateway didn't emit tool_calls.
function extractFallbackSteps(text) {
  if (typeof text !== "string") return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{"), end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(candidate.slice(start, end + 1));
    const args = Array.isArray(obj?.steps) ? obj
      : (obj?.name === "desktop" && Array.isArray(obj?.arguments?.steps) ? obj.arguments : null);
    if (args) return { steps: args.steps, ...(typeof args.expect === "string" ? { expect: args.expect } : {}) };
  } catch {}
  return null;
}

function finishReply(toolCall, text) {
  if (toolCall) return { toolCall, text };
  const fb = extractFallbackSteps(text);
  if (fb) return { toolCall: { id: "fallback_1", name: DESKTOP_TOOL.name, args: fb }, text };
  return { toolCall: null, text };
}

function parseAnthropicJson(data) {
  const blocks = Array.isArray(data.content) ? data.content : [];
  const use = blocks.find((b) => b.type === "tool_use" && b.name === DESKTOP_TOOL.name);
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  return finishReply(use ? { id: use.id || "call_1", name: use.name, args: use.input } : null, text);
}

function parseOpenAIJson(data) {
  const msg = data.choices?.[0]?.message || {};
  const tc = (msg.tool_calls || []).find((c) => c.function?.name === DESKTOP_TOOL.name);
  const text = typeof msg.content === "string" ? msg.content.trim() : "";
  if (tc) {
    let args;
    try { args = typeof tc.function.arguments === "string" ? JSON.parse(tc.function.arguments) : tc.function.arguments; }
    catch { throw new InvalidPlanError("malformed tool JSON", "Return valid JSON for desktop({ steps: [...] })."); }
    return finishReply({ id: tc.id || "call_1", name: DESKTOP_TOOL.name, args }, text);
  }
  return finishReply(null, text);
}

async function callModel(provider, system, messages, io = {}, { stream = true, onStep, signal, effort = null, eagerInputStreaming = false } = {}) {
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
    // Place a sliding prompt-cache breakpoint on the newest user/tool_result turn
    // so subsequent rounds reuse the entire prior history prefix from Anthropic's KV cache.
    for (let i = converted.length - 1; i >= 0; i--) {
      if (converted[i].role === "user" && converted[i].content.length > 0) {
        const lastBlock = converted[i].content[converted[i].content.length - 1];
        converted[i] = {
          ...converted[i],
          content: [...converted[i].content.slice(0, -1), { ...lastBlock, cache_control: { type: "ephemeral" } }],
        };
        break;
      }
    }
    const headers = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(provider.key ? { "x-api-key": provider.key } : {}),
    };
    const payload = {
      model: provider.model,
      max_tokens: 1024,
      ...(effort ? { output_config: { effort } } : {}),
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      tools: [{
        name: DESKTOP_TOOL.name,
        description: DESKTOP_TOOL.description,
        input_schema: DESKTOP_TOOL.parameters,
        ...(stream && eagerInputStreaming ? { eager_input_streaming: true } : {}),
        cache_control: { type: "ephemeral" },
      }],
      tool_choice: { type: "auto" },
      messages: converted,
    };
    if (stream) {
      const res = await streamAnthropic(provider.url, headers, payload, {
        ...io, onStep, signal, label: provider.name, parseJsonFallback: parseAnthropicJson,
      });
      return res.streamed ? finishReply(res.toolCall, res.text) : res;
    }
    return parseAnthropicJson(await postJson(provider.url, headers, payload, { ...io, signal, label: provider.name }));
  }

  // OpenAI-compatible /chat/completions (OpenAI, Gemini, DeepSeek, OpenRouter, Ollama, custom gateways).
  const converted = [{ role: "system", content: system }];
  const imagePart = (img) => ({ type: "image_url", image_url: { url: img.dataUrl || `data:${img.mediaType};base64,${img.base64}` } });
  for (const m of messages) {
    if (m.role === "user") {
      if (m.images?.length) {
        const parts = m.images.map(imagePart);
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
      converted.push({ role: "tool", tool_call_id: m.toolCallId, content: m.text || "ok" });
      if (m.images?.length) {
        const parts = m.images.map(imagePart);
        parts.push({ type: "text", text: m.imageNote || "Updated window screenshot." });
        converted.push({ role: "user", content: parts });
      }
    }
  }
  const headers = {
    "content-type": "application/json",
    ...(provider.key ? { authorization: `Bearer ${provider.key}` } : {}),
  };
  const payload = {
    model: provider.model,
    ...(effort ? { reasoning_effort: effort } : { temperature: 0 }),
    tools: [{ type: "function", function: DESKTOP_TOOL }],
    tool_choice: "auto",
    messages: converted,
  };
  if (stream) {
    const res = await streamOpenAI(provider.url, headers, payload, {
      ...io, onStep, signal, label: provider.name, parseJsonFallback: parseOpenAIJson,
    });
    return res.streamed ? finishReply(res.toolCall, res.text) : res;
  }
  return parseOpenAIJson(await postJson(provider.url, headers, payload, { ...io, signal, label: provider.name }));
}

const normCoord = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1000;

// Structural signature for the parallel watcher: tracks window title + interactive controls
// while ignoring volatile live values (clocks, counters, live tickers) to prevent false aborts.
export function structuralSig(obs) {
  return JSON.stringify([obs.where?.window || "", (obs.items || []).map((it) => [it.ref, it.role, it.label])]);
}

// surfaceContains checks (case-insensitive) the window title, visible text and each control's label/value.
export function surfaceContains(obs, needle) {
  const n = String(needle || "").trim().toLowerCase();
  if (!n) return false;
  const has = (s) => typeof s === "string" && s.toLowerCase().includes(n);
  if (has(obs?.where?.window) || (obs?.context || []).some(has)) return true;
  return (obs?.items || []).some((it) => has(it?.label) || has(it?.value));
}

function validateStep(raw, index, { itemsByRef, valuesByName, strictValues, activeZoom, zoomCount, visionMode }) {
  if (!raw || typeof raw !== "object") throw new InvalidPlanError(`step ${index + 1} is not an object`);
  const { action, effect } = raw;
  if (!ACTIONS.includes(action))
    throw new InvalidPlanError(`unknown action "${action}"`, `Use one of: ${ACTIONS.join(", ")}.`);
  if (!EFFECTS.includes(effect))
    throw new InvalidPlanError(`invalid effect "${effect}"`, `Give every step an effect from: ${EFFECTS.join(", ")}.`);
  if (SOLO_ACTIONS.has(action) && effect !== "none")
    throw new InvalidPlanError(`${action} requires effect="none"`, `Use effect="none" for ${action}.`);

  const s = { ...raw };
  if (s.ref !== undefined) s.ref = String(s.ref).replace(/^@/, "");
  if (typeof s.label === "string") s.label = s.label.trim();
  const mapPt = (x, y) => activeZoom ? mapFromCrop({ x, y }, activeZoom.region) : { x, y };
  const resolveText = (obj, where) => {
    if (obj.value_name) {
      if (!valuesByName.has(obj.value_name))
        throw new InvalidPlanError(`unknown value_name "${obj.value_name}"`, `Use one of: ${[...valuesByName.keys()].join(", ") || "(none supplied)"}.`);
      return valuesByName.get(obj.value_name).text;
    }
    if (typeof obj.text === "string" && obj.text.length > 0) {
      if (strictValues)
        throw new InvalidPlanError("literal typing disabled (--strict-values)", "Pick a caller-supplied value_name.");
      return obj.text;
    }
    throw new InvalidPlanError(`${where} needs value_name or text`, "Provide value_name (for supplied values) or non-empty text.");
  };

  if (action === "click") {
    if (s.ref && !activeZoom) {
      if (!itemsByRef.has(s.ref))
        throw new InvalidPlanError(`unknown ref "${s.ref}"`, "Pick a ref from the current control list, a dynamic label, or x and y (0-1000).");
      delete s.label;
    } else if (s.label && !activeZoom) {
      delete s.ref;
    } else if (normCoord(s.x) && normCoord(s.y)) {
      const pt = mapPt(s.x, s.y);
      s.x = pt.x; s.y = pt.y; delete s.ref; delete s.label;
    } else {
      throw new InvalidPlanError("click needs ref, label or x,y", "Provide ref from the control list, a dynamic label, or x and y in 0-1000.");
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
        throw new InvalidPlanError(`unknown ref "${s.ref}"`, "Pick a ref from the current control list, a dynamic label, or x and y.");
      delete s.label;
    } else if (s.label && !activeZoom) {
      delete s.ref;
    } else if (s.x !== undefined || s.y !== undefined) {
      if (!normCoord(s.x) || !normCoord(s.y))
        throw new InvalidPlanError("type coordinates out of range", "Give x and y between 0 and 1000.");
      const pt = mapPt(s.x, s.y);
      s.x = pt.x; s.y = pt.y; delete s.ref; delete s.label;
    }
    s.resolvedText = resolveText(s, "type");
  } else if (action === "fill") {
    if (activeZoom)
      throw new InvalidPlanError("fill unsupported in close-up", "Use a point action in a close-up, or look to return to full window.");
    if (!Array.isArray(s.fields) || s.fields.length < 1 || s.fields.length > MAX_FILL_FIELDS)
      throw new InvalidPlanError(`fill needs 1-${MAX_FILL_FIELDS} fields`, `Provide fields: [{ ref or label, text or value_name }, ...].`);
    s.fields = s.fields.map((rawField, fi) => {
      if (!rawField || typeof rawField !== "object")
        throw new InvalidPlanError(`fill field ${fi + 1} is not an object`);
      const f = { ...rawField };
      if (f.ref !== undefined) f.ref = String(f.ref).replace(/^@/, "");
      if (typeof f.label === "string") f.label = f.label.trim();
      if (f.ref) {
        if (!itemsByRef.has(f.ref))
          throw new InvalidPlanError(`unknown ref "${f.ref}" in fill field ${fi + 1}`, "Pick a valid ref or use label.");
        delete f.label;
      } else if (!f.label) {
        throw new InvalidPlanError(`fill field ${fi + 1} needs ref or label`, "Give each fill field a ref or label.");
      }
      f.resolvedText = resolveText(f, `fill field ${fi + 1}`);
      return f;
    });
  } else if (action === "key") {
    if (typeof s.combo !== "string" || !s.combo.trim())
      throw new InvalidPlanError("key needs combo", "Provide a key combo such as return, escape, tab or cmd+k.");
  } else if (action === "scroll") {
    if (!["up", "down", "left", "right"].includes(s.direction))
      throw new InvalidPlanError("scroll needs direction", "direction must be up, down, left or right.");
    if (s.ref && !activeZoom) {
      if (!itemsByRef.has(s.ref))
        throw new InvalidPlanError(`unknown ref "${s.ref}"`, "Pick a valid ref, label, or omit target to scroll the window.");
      delete s.label;
    } else if (s.label && !activeZoom) {
      delete s.ref;
    }
    if (s.x !== undefined || s.y !== undefined) {
      if (!normCoord(s.x) || !normCoord(s.y)) throw new InvalidPlanError("scroll coords out of range");
      const pt = mapPt(s.x, s.y);
      s.x = pt.x; s.y = pt.y;
    }
    s.lines = Number.isInteger(s.lines) && s.lines >= 1 && s.lines <= 50 ? s.lines : 5;
  } else if (action === "menu") {
    if (typeof s.path !== "string" || !s.path.trim())
      throw new InvalidPlanError("menu needs path", 'Provide a menu path like "File > New".');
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
  return s;
}

function checkBatchRules(steps, activeZoom) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS_PER_BATCH)
    throw new InvalidPlanError("invalid step count", `Provide 1 to ${MAX_STEPS_PER_BATCH} steps in desktop({ steps: [...] }).`);
  if (steps.length > 1 && steps.some((s) => SOLO_ACTIONS.has(s?.action)))
    throw new InvalidPlanError("solo action mixed with batch", "zoom, look, done and blocked must each be alone in steps.");
  if (activeZoom) {
    if (steps.length !== 1)
      throw new InvalidPlanError("multiple steps in close-up", "In a close-up, send ONE action at a point in the crop, or look to return to full window.");
    const a = steps[0]?.action;
    if (a === "zoom")
      throw new InvalidPlanError("nested zoom", "Already in a close-up; act at one point in this image or look to return to full window.");
    if (!["click", "drag", "scroll", "type", "look", "done", "blocked"].includes(a))
      throw new InvalidPlanError("unsupported close-up action", "In a close-up, use click/drag/scroll/type at a point, or look to return to full window.");
  }
}

// validateBatch validates every step in a model's proposed batch.
// Maps active close-up crop coordinates back to 0..1000 full-window coordinates.
export function validateBatch(args, ctx) {
  checkBatchRules(args?.steps, ctx.activeZoom);
  return args.steps.map((raw, i) => validateStep(raw, i, ctx));
}

function formatControlLine(it) {
  const val = it.value ? ` = "${it.value}"` : "";
  const st = it.state ? ` (${it.state})` : "";
  const sel = it.selected ? " (selected)" : "";
  return `@${it.ref} [${it.role}/${it.kind}] "${it.label}"${val}${st}${sel}`;
}

function sameControl(a, b) {
  return a && b &&
    a.role === b.role && a.kind === b.kind && a.label === b.label &&
    (a.value || "") === (b.value || "") &&
    (a.state || "") === (b.state || "") &&
    Boolean(a.selected) === Boolean(b.selected);
}

// Co-located duplicate controls (a wrapper row plus its inner button, or two identical
// entries for one label) cost tokens without adding a usable target: keep the first ref
// for exact duplicates, or the more actionable/specific control for wrapper pairs.
const WRAPPER_ROLES = new Set(["Row", "Group", "Other", "Cell", "List", "Outline", "Section", "ScrollArea", "Window", "SplitGroup", "LayoutItem", "Pane"]);
const ACTIONABLE_ROLES = new Set(["Button", "Link", "CheckBox", "RadioButton", "PopUpButton", "MenuButton", "MenuItem", "DisclosureTriangle", "TextField", "TextArea", "ComboBox", "SearchField", "Slider", "TabGroup", "Tab"]);

function normalizeLabel(label) {
  return String(label || "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[.…:：]+$/, "").trim();
}

function controlScore(it) {
  let score = it.kind === "CLICK" ? 2 : 1;
  if (ACTIONABLE_ROLES.has(it.role)) score += 4;
  if (WRAPPER_ROLES.has(it.role)) score -= 3;
  return score;
}

function controlRect(it) {
  const r = it.frame || it.bounds || it.rect;
  if (!r) return null;
  const [x, y, w, h] = [r.x ?? r.minX, r.y ?? r.minY, r.w ?? r.width, r.h ?? r.height];
  return [x, y, w, h].every(Number.isFinite) ? { x, y, w, h } : null;
}

function sameGeometry(a, b) {
  if (!a || !b) return false;
  const inter = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const union = a.w * a.h + b.w * b.h - inter;
  if (union > 0 && inter / union >= 0.8) return true;
  const cx1 = a.x + a.w / 2, cy1 = a.y + a.h / 2, cx2 = b.x + b.w / 2, cy2 = b.y + b.h / 2;
  return Math.abs(cx1 - cx2) <= 4 && Math.abs(cy1 - cy2) <= 4;
}

// dedupeControls keeps every item's original ref so ByRef lookups stay valid.
export function dedupeControls(items) {
  if (!Array.isArray(items) || items.length < 2) return items || [];
  const kept = [], byLabel = new Map();
  for (const it of items) {
    const key = normalizeLabel(it.label);
    const prevIdxs = key ? (byLabel.get(key) || []) : [];
    let dup = null;
    for (const idx of prevIdxs) {
      const prev = kept[idx];
      const a = controlRect(prev), b = controlRect(it);
      const geo = sameGeometry(a, b);
      const exact = sameControl(prev, { ...it, label: prev.label });
      const wrapperPair = WRAPPER_ROLES.has(prev.role) !== WRAPPER_ROLES.has(it.role) && (geo || !a || !b);
      const overlapping = geo && prev.kind === it.kind;
      if (exact || wrapperPair || overlapping) { dup = idx; break; }
    }
    if (dup !== null) {
      if (controlScore(it) > controlScore(kept[dup])) kept[dup] = it;
      continue;
    }
    const idx = kept.length;
    kept.push(it);
    if (key) {
      let bucket = byLabel.get(key);
      if (!bucket) { bucket = []; byLabel.set(key, bucket); }
      bucket.push(idx);
    }
  }
  return kept;
}

function dedupeObs(obs) {
  return obs?.items ? { ...obs, items: dedupeControls(obs.items) } : obs;
}

function compactRefRanges(refs) {
  const nums = refs.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!nums.length) return "";
  const out = [];
  let start = nums[0], prev = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === prev + 1) { prev = nums[i]; continue; }
    out.push(start === prev ? `@${start}` : `@${start}..@${prev}`);
    start = prev = nums[i];
  }
  out.push(start === prev ? `@${start}` : `@${start}..@${prev}`);
  return out.join(", ");
}

function formatSurface(obs, values, hasImage) {
  const items = obs.items || [];
  const lines = [`App: ${obs.where.app} | Window: "${obs.where.window}"`];
  if (items.length) {
    lines.push("Controls:");
    for (const it of items) lines.push(`  ${formatControlLine(it)}`);
  } else {
    lines.push("Controls: (none — empty AX tree; act with 0-1000 coordinates on the screenshot)");
  }
  if (obs.context?.length) lines.push("Visible text: " + obs.context.slice(0, 30).join(" | "));
  if (values.length) lines.push("Supplied value names (use value_name, never invent values): " + values.map((v) => v.name).join(", "));
  if (hasImage) lines.push("Screenshot attached (coordinates are 0-1000 across this window image).");
  return lines.join("\n");
}

// formatSurfaceDelta emits a compact diff on steady-state follow-up rounds (>=40% identical refs),
// preserving exact @ref validity while cutting prefill tokens; falls back to full formatSurface on major transitions.
export function formatSurfaceDelta(prevObs, obs, values, hasImage) {
  if (!prevObs || prevObs.where.app !== obs.where.app || prevObs.where.window !== obs.where.window ||
      !prevObs.items.length || !obs.items.length) {
    return formatSurface(obs, values, hasImage);
  }
  const prevItems = prevObs.items, curItems = obs.items;
  const prevByRef = new Map(prevItems.map((it) => [String(it.ref), it]));
  const curByRef = new Map(curItems.map((it) => [String(it.ref), it]));
  const unchangedRefs = [], changedLines = [], removedLines = [];
  for (const it of curItems) {
    const key = String(it.ref);
    const old = prevByRef.get(key);
    if (sameControl(old, it)) unchangedRefs.push(key);
    else changedLines.push(`  ${old ? "~" : "+"} ${formatControlLine(it)}`);
  }
  for (const it of prevItems) {
    if (!curByRef.has(String(it.ref))) removedLines.push(`  - @${it.ref} "${it.label}"`);
  }
  const denom = Math.max(prevItems.length, curItems.length);
  if (unchangedRefs.length / denom < 0.4) return formatSurface(obs, values, hasImage);

  const lines = [`App: ${obs.where.app} | Window: "${obs.where.window}" (delta)`];
  lines.push(`Unchanged controls (still valid): ${compactRefRanges(unchangedRefs)}`);
  if (changedLines.length) {
    lines.push("Changed/Added controls:");
    lines.push(...changedLines);
  } else if (!removedLines.length) {
    lines.push("Controls: (no AX control changes)");
  }
  if (removedLines.length) {
    lines.push("Removed controls:");
    lines.push(...removedLines);
  }
  const prevCtx = new Set(prevObs.context || []);
  const curCtx = obs.context || [];
  const addedCtx = curCtx.filter((t) => !prevCtx.has(t));
  if (addedCtx.length) lines.push("New visible text: " + addedCtx.slice(0, 20).join(" | "));
  else if (curCtx.length !== (prevObs.context || []).length && curCtx.length)
    lines.push("Visible text: " + curCtx.slice(0, 30).join(" | "));
  if (values.length) lines.push("Supplied value names (use value_name, never invent values): " + values.map((v) => v.name).join(", "));
  if (hasImage) lines.push("Screenshot attached (coordinates are 0-1000 across this window image).");
  return lines.join("\n");
}

export function buildSystemPrompt(surface, goal) {
  return [
    `Drive ${surface} in the background toward the goal with desktop().`,
    `Goal: ${goal}`,
    `1. Batch 1-${MAX_STEPS_PER_BATCH} safe steps: "ref"=listed control; "label"=control in dialogs/sheets/menus opened by an earlier step in this batch; "fill"=several fields.`,
    `2. 0-1000 normalized window coordinates (x, y) for canvases, charts, or unlisted controls.`,
    `3. Small unclear target: zoom alone with {x,y,w,h} first (max ${MAX_ZOOMS}/run). Never guess coordinates.`,
    `4. Set each step's "effect" honestly (none, pay, delete, send, move, run, agree); never downplay irreversible or external actions.`,
    `5. No visible change after click/scroll: don't blindly repeat; inspect and try another target or strategy.`,
    `6. done only when visibly confirmed; blocked for captcha, login, permission prompt, or irreversible confirmation needing a person.`,
    `7. When a batch finishes the goal, set expect to distinctive post-action text/title to verify locally and skip an extra round.`,
  ].join("\n");
}

function describeStep(s, itemsByRef) {
  const it = s.ref ? itemsByRef.get(s.ref) : null;
  if (s.action === "click") return it ? `click @${it.ref} "${it.label}"` : s.label ? `click label "${s.label}"` : `click (${Math.round(s.x)},${Math.round(s.y)})`;
  if (s.action === "drag") return `drag (${Math.round(s.x)},${Math.round(s.y)})->(${Math.round(s.to_x)},${Math.round(s.to_y)})`;
  if (s.action === "type") return `type ${s.value_name ? `value=${s.value_name}` : `"${s.resolvedText.slice(0, 24)}"`}${it ? ` -> @${it.ref}` : s.label ? ` -> "${s.label}"` : ""}`;
  if (s.action === "fill") return `fill ${s.fields.length} field(s)`;
  if (s.action === "key") return `key ${s.combo}`;
  if (s.action === "scroll") return `scroll ${s.direction} x${s.lines}${s.label ? ` "${s.label}"` : ""}`;
  if (s.action === "menu") return `menu "${s.path}"`;
  return s.action;
}

// runSurfaceWatcher monitors the target window during LLM inference (calling onDrift on any
// structural drift before step 1) and stays open on native AXObserver during batch execution
// (calling onModalInterrupt if an unexpected sheet/window/alert pops up mid-batch).
async function runSurfaceWatcher(
  driver,
  baselineSig,
  watchSignal,
  abortSignal,
  { intervalMs, onDrift, isExecuting, onModalInterrupt },
) {
  const stopped = () => watchSignal.aborted || abortSignal.aborted;
  const checkDrift = async () => {
    if (stopped() || isExecuting?.()) return;
    try {
      const cur = await driver.watchSig();
      if (!watchSignal.aborted && !isExecuting?.() && cur && cur !== baselineSig) onDrift();
    } catch {
      // Transient watch read error must not break the round.
    }
  };
  if (typeof driver.subscribeWatch === "function") {
    let checking = false;
    let queued = false;
    const drain = async () => {
      do {
        queued = false;
        await checkDrift();
      } while (queued && !stopped() && !isExecuting?.());
      checking = false;
    };
    let unsub = null;
    try {
      unsub = await driver.subscribeWatch((ev) => {
        if (stopped()) return;
        if (isExecuting?.()) {
          if (MODAL_NOTIFICATIONS.has(ev?.notification)) onModalInterrupt?.(ev.notification);
          return;
        }
        if (checking) { queued = true; return; }
        checking = true;
        drain();
      });
    } catch {
      unsub = null;
    }
    if (typeof unsub === "function") {
      try {
        if (!stopped()) {
          await new Promise((resolve) => {
            watchSignal.addEventListener("abort", resolve, { once: true });
          });
        }
      } finally {
        await Promise.resolve(unsub()).catch(() => {});
      }
      return;
    }
  }
  while (!stopped() && !isExecuting?.()) {
    try { await delay(intervalMs, undefined, { signal: watchSignal }); }
    catch { break; }
    if (stopped() || isExecuting?.()) break;
    await checkDrift();
  }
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
  const valuesByName = new Map((o.values || []).map((v) => [v.name, v]));
  const system = buildSystemPrompt(surface, o.goal);
  const until = typeof o.until === "string" ? o.until.trim() : "";
  const streamEnabled = o.stream !== false;
  const watchIntervalMs = io.watchIntervalMs ?? 250;
  const baseEffort = o.effort ?? "low";
  let effortSupported = baseEffort !== "none";
  let eagerSupported = true;
  let watchEnabled = o.watch !== false && typeof driver.watchSig === "function" && !o.dryRun;
  let watchAborts = 0;

  const takeShot = async (required, opts) => {
    if (o.vision === "never" || !driver.shot) return null;
    try { return await driver.shot(opts); }
    catch (e) {
      if (required) throw e;
      log(`   warning: screenshot unavailable (${e.message}); continuing with AX only`);
      return null;
    }
  };

  // Combined observe+shot when available; keep r.obs even with a null shot, and fall
  // back to driver.observe() + takeShot() if observeWithShot throws or is absent.
  const observeCombined = async (before, wantShot) => {
    let nextObs = null, nextShot = null;
    if (wantShot && typeof driver.observeWithShot === "function") {
      try {
        const r = await driver.observeWithShot(before);
        if (r?.obs) { nextObs = dedupeObs(r.obs); nextShot = r.shot || null; }
      } catch (e) {
        log(`   warning: combined observe+shot failed (${e.message}); falling back`);
      }
    }
    if (!nextObs) {
      nextObs = dedupeObs(await driver.observe(before));
      if (wantShot) nextShot = await takeShot(o.vision === "always");
    }
    return { obs: nextObs, shot: nextShot };
  };

  const initObs = await observeCombined(undefined, o.vision === "always");
  let obs = initObs.obs;
  let lastShot = initObs.shot;
  if (until && surfaceContains(obs, until)) {
    log(`done: matched "${until}" — 0 action(s) in ${secs()}s — ${JSON.stringify(obs.where)}`);
    return { ok: true, actions: 0, rounds: 0, where: obs.where, summary: `matched "${until}"` };
  }
  let visualActive = o.vision === "always" || (o.vision === "auto" && obs.items.length === 0);
  let activeRegion = null;
  let zoomCount = 0;
  let totalActions = 0;
  let stuckStreak = 0;

  const stepUsesDynamicLabel = (s) => Boolean(s.label || (s.action === "fill" && s.fields.every((f) => f.label)));
  const modalSkipMsg = (idx, notif) =>
    `step ${idx + 1} skipped (unexpected modal ${notif} opened mid-batch): remaining steps skipped; re-observed fresh state`;

  if (visualActive && !lastShot) lastShot = await takeShot(o.vision === "always");
  const initImages = lastShot ? [shotToImg(lastShot)] : [];
  const messages = [{ role: "user", text: formatSurface(obs, o.values || [], initImages.length > 0), images: initImages }];
  const pushResult = (toolCallId, text, img, imageNote) =>
    messages.push({ role: "tool_result", toolCallId, text, images: img ? [img] : [], ...(imageNote ? { imageNote } : {}) });

  for (let round = 1; round <= o.steps; round++) {
    const itemsByRef = new Map(obs.items.map((it) => [String(it.ref), it]));
    const winText = windowText(obs);
    const valCtx = {
      itemsByRef, valuesByName, strictValues: !!o.strictValues,
      activeZoom: activeRegion ? { region: activeRegion } : null, zoomCount, visionMode: o.vision,
    };

    // Execute one validated step against the desktop driver, tracking coord/scroll state.
    const executeStep = async (s, stepIdx, state) => {
      if ((s.x !== undefined || s.to_x !== undefined) && !lastShot) {
        lastShot = await takeShot(true);
        if (!state.beforeShot) state.beforeShot = lastShot;
      }
      const target = s.ref ? itemsByRef.get(s.ref) : null;
      const px = s.x !== undefined ? normToWindow({ x: s.x, y: s.y }, lastShot) : null;
      const toPx = s.to_x !== undefined ? normToWindow({ x: s.to_x, y: s.to_y }, lastShot) : null;
      try {
        const desc = await driver.act(s, { target, px, toPx, itemsByRef });
        totalActions++;
        state.outcomes.push(desc || describeStep(s, itemsByRef));
        if (s.action === "click" && s.x !== undefined) state.lastCoordPt = { x: s.x, y: s.y };
        if (s.action === "drag") state.lastCoordPt = { x: s.to_x, y: s.to_y };
        if (s.action === "scroll") state.lastScroll = { x: s.x ?? 500, y: s.y ?? 500, direction: s.direction };
        return true;
      } catch (e) {
        if (RECOVERABLE_ACT_ERR.test(e.message)) {
          state.staleHit = `step ${stepIdx + 1} refused (${e.message}): remaining steps skipped; re-observed fresh state`;
          return false;
        }
        throw e;
      }
    };

    let steps = null, toolCall = null, assistantText = "";
    let execState = null;
    let drifted = false;

    for (let repair = 0; repair <= MAX_REPAIRS_PER_ROUND; repair++) {
      const ac = new AbortController();
      let abortReason = null;
      const abortWith = (reason) => {
        if (!abortReason) { abortReason = reason; ac.abort(); }
      };

      // Parallel structural surface watcher: cancels stale inference on external drift before step 1,
      // and keeps native AXObserver open during batch execution to catch unexpected modals/sheets.
      const watchAc = new AbortController();
      const stopWatcher = () => watchAc.abort();
      let executing = false;
      let modalHit = null;
      const watcherDone = watchEnabled
        ? runSurfaceWatcher(driver, structuralSig(obs), watchAc.signal, ac.signal, {
            intervalMs: watchIntervalMs,
            onDrift: () => abortWith({ kind: "drift" }),
            isExecuting: () => executing,
            onModalInterrupt: (notif) => { if (!modalHit) modalHit = notif; },
          })
        : Promise.resolve();

      // Pipelined execution state when SSE streams tool-call steps incrementally.
      const pipeState = {
        beforeShot: lastShot,
        outcomes: [],
        staleHit: null,
        lastCoordPt: null,
        lastScroll: null,
        dispatched: [],
        seenRaw: [],
        invalidNote: null,
        fatalError: null,
        chain: Promise.resolve(),
      };
      const canPipeline = streamEnabled && !o.dryRun;

      const onStep = canPipeline ? (rawStep, idx) => {
        if (abortReason || pipeState.staleHit || pipeState.fatalError) return;
        pipeState.seenRaw.push(rawStep);
        let validated;
        try {
          checkBatchRules(pipeState.seenRaw, valCtx.activeZoom);
          if (SOLO_ACTIONS.has(rawStep?.action)) return; // handled once stream finishes
          validated = validateStep(rawStep, idx, valCtx);
        } catch (e) {
          if (e instanceof InvalidPlanError) {
            if (pipeState.dispatched.length === 0) abortWith({ kind: "invalid", error: e });
            else {
              pipeState.invalidNote = `step ${idx + 1} skipped (${e.hint})`;
              abortWith({ kind: "partial_invalid" });
            }
            return;
          }
          abortWith({ kind: "fatal", error: e });
          return;
        }
        const resolved = validated.ref ? itemsByRef.get(validated.ref) : null;
        const risk = assessEffect(validated, resolved, winText, itemsByRef);
        if (risk.risky && !o.allowRisky) {
          const prefix = pipeState.dispatched.length === 0 ? "nothing executed" : `${pipeState.dispatched.length} earlier safe step(s) executed`;
          abortWith({ kind: "risky", error: new Error(`risky step ${idx + 1} (${risk.reason}); ${prefix} — rerun with --allow-risky if intended`) });
          return;
        }
        // Switch watcher from pre-action drift mode to mid-batch modal guard (native AXObserver stays open).
        executing = true;
        activeRegion = null;
        pipeState.dispatched.push(validated);
        pipeState.chain = pipeState.chain.then(async () => {
          if (pipeState.staleHit || pipeState.fatalError) return;
          if (idx > 0 && modalHit && !stepUsesDynamicLabel(validated)) {
            pipeState.staleHit = modalSkipMsg(idx, modalHit);
            abortWith({ kind: "stale" });
            return;
          }
          try {
            const ok = await executeStep(validated, idx, pipeState);
            if (!ok) abortWith({ kind: "stale" });
          } catch (e) {
            pipeState.fatalError = e;
            abortWith({ kind: "fatal", error: e });
          }
        });
      } : undefined;

      compactMessagesForCache(messages, { activeZoom: Boolean(activeRegion) });
      const roundEffort = effortSupported
        ? effectiveEffort(baseEffort, { repair, stuckStreak, activeZoom: Boolean(activeRegion) })
        : null;
      const t0 = Date.now();
      let res = null;
      let callErr = null;
      try {
        try {
          res = await callModel(provider, system, messages, io, {
            stream: streamEnabled, onStep, signal: ac.signal, effort: roundEffort,
            eagerInputStreaming: eagerSupported && streamEnabled,
          });
        } catch (e) {
          let err = e;
          if (pipeState.dispatched.length === 0 && !abortReason) {
            let effortOn = Boolean(roundEffort);
            let eagerOn = eagerSupported && streamEnabled && provider.api === "anthropic";
            while (err) {
              const msg = err?.message || "";
              const eagerHit = eagerOn && isEagerStreamingRejected(err);
              const effortHit = effortOn && isEffortRejected(err);
              if (eagerHit && (/eager_input_streaming/i.test(msg) || !effortHit)) {
                eagerOn = false; eagerSupported = false;
              } else if (effortHit) {
                effortOn = false; effortSupported = false;
              } else break;
              try {
                res = await callModel(provider, system, messages, io, {
                  stream: streamEnabled, onStep, signal: ac.signal,
                  effort: effortOn ? roundEffort : null,
                  eagerInputStreaming: eagerOn,
                });
                err = null;
              } catch (e2) {
                err = e2;
              }
            }
          }
          if (err) callErr = err;
        }
        await pipeState.chain;
      } finally {
        stopWatcher();
        await watcherDone;
      }
      const ms = Date.now() - t0;

      if (pipeState.fatalError) throw pipeState.fatalError;
      if (abortReason?.kind === "risky") throw abortReason.error;
      if (abortReason?.kind === "fatal") throw abortReason.error;

      if (abortReason?.kind === "drift" && pipeState.dispatched.length === 0) {
        watchAborts++;
        log(`${String(round).padStart(2)} ${provider.name} ${String(ms).padStart(4)}ms  window changed mid-thought; re-observing`);
        if (watchAborts >= MAX_WATCH_ABORTS) {
          watchEnabled = false;
          log(`   watcher paused (dynamic surface after ${watchAborts} drift aborts)`);
        }
        obs = dedupeObs(await driver.observe());
        if (visualActive) lastShot = await takeShot(o.vision === "always");
        messages.push({
          role: "user",
          text: `Window changed while deciding; updated state:\n${formatSurface(obs, o.values || [], Boolean(lastShot))}`,
          images: lastShot ? [shotToImg(lastShot)] : [],
        });
        drifted = true;
        break;
      }

      if (abortReason?.kind === "invalid" && pipeState.dispatched.length === 0) {
        if (repair < MAX_REPAIRS_PER_ROUND) {
          const id = `stream_invalid_${round}_${repair}`;
          messages.push({ role: "assistant", text: "", toolCall: { id, name: DESKTOP_TOOL.name, args: { steps: [] } } });
          messages.push({ role: "tool_result", toolCallId: id, isError: true, text: `Invalid plan: ${abortReason.error.hint}` });
          continue;
        }
        throw abortReason.error;
      }

      // If stream aborted mid-batch after >=1 pipelined steps already executed (stale ref or partial invalid),
      // synthesize the assistant toolCall from the dispatched steps and re-observe cleanly.
      if ((abortReason?.kind === "stale" || abortReason?.kind === "partial_invalid") && pipeState.dispatched.length > 0) {
        steps = pipeState.dispatched;
        toolCall = { id: `stream_${round}`, name: DESKTOP_TOOL.name, args: { steps } };
        execState = pipeState;
        log(`${String(round).padStart(2)} ${provider.name} ${String(ms).padStart(4)}ms  ${steps.map((s) => describeStep(s, itemsByRef)).join(" -> ")} (streamed)`);
        break;
      }

      if (callErr) throw callErr;

      assistantText = res.text || "";
      if (!res.toolCall) {
        if (repair < MAX_REPAIRS_PER_ROUND) {
          messages.push({ role: "assistant", text: assistantText });
          messages.push({ role: "user", text: `Use the desktop tool with 1-${MAX_STEPS_PER_BATCH} steps, or action='done'/'blocked'.` });
          continue;
        }
        throw new Error(`model did not call desktop tool (${assistantText.slice(0, 120) || "empty reply"}) after ${totalActions} action(s), ${secs()}s`);
      }
      toolCall = res.toolCall;
      if (toolCall && (!toolCall.args || typeof toolCall.args !== "object") && pipeState.dispatched.length > 0)
        toolCall = { ...toolCall, args: { steps: pipeState.dispatched } };
      if (pipeState.dispatched.length > 0) {
        steps = pipeState.dispatched;
        execState = pipeState;
        log(`${String(round).padStart(2)} ${provider.name} ${String(ms).padStart(4)}ms  ${steps.map((s) => describeStep(s, itemsByRef)).join(" -> ")} (streamed)`);
        break;
      }
      try {
        steps = validateBatch(toolCall.args, valCtx);
        log(`${String(round).padStart(2)} ${provider.name} ${String(ms).padStart(4)}ms  ${steps.map((s) => describeStep(s, itemsByRef)).join(" -> ")}`);
        break;
      } catch (e) {
        if (!(e instanceof InvalidPlanError) || repair >= MAX_REPAIRS_PER_ROUND) throw e;
        messages.push({ role: "assistant", text: assistantText, toolCall: { ...toolCall, args: toolCall.args || { steps: [] } } });
        messages.push({ role: "tool_result", toolCallId: toolCall.id, isError: true, text: `Invalid plan: ${e.hint}` });
      }
    }

    if (drifted) { round--; continue; }

    messages.push({ role: "assistant", text: assistantText, toolCall });

    const first = steps[0];
    if (first.action === "done") {
      if (until && !surfaceContains(obs, until)) {
        pushResult(toolCall.id, `Not done: the window does not show "${until}" yet. Continue toward the goal.`);
        continue;
      }
      const summary = first.summary ? ` — ${first.summary}` : "";
      log(`done: ${totalActions} action(s) in ${secs()}s — ${JSON.stringify(obs.where)}${summary} (verify independently)`);
      return { ok: true, actions: totalActions, rounds: round, where: obs.where, summary: first.summary || "" };
    }
    if (first.action === "blocked") {
      throw new Error(`blocked: ${first.reason || "human input required"} after ${totalActions} action(s), ${secs()}s`);
    }

    // Read-only `look`: attach a fresh full-window screenshot.
    if (first.action === "look") {
      visualActive = true;
      activeRegion = null;
      lastShot = await takeShot(true);
      pushResult(toolCall.id, formatSurface(obs, o.values || [], true), shotToImg(lastShot), "Fresh full-window screenshot (0-1000 coordinates).");
      continue;
    }

    // Read-only `zoom`: capture fresh window (natively cropped at full Retina resolution when supported),
    // verify target region didn't drift, and return the close-up crop.
    if (first.action === "zoom") {
      visualActive = true;
      const fresh = await takeShot(true, { crop: first.box });
      if (lastShot && patchChanged(lastShot.image, fresh.image, first.box).changed) {
        const full = fresh.region ? await takeShot(true) : fresh;
        lastShot = full;
        activeRegion = null;
        pushResult(
          toolCall.id,
          "Target region changed while deciding; returning the fresh full window instead. Decide again using full-screen 0-1000 coordinates.",
          shotToImg(full),
          "Fresh full-window screenshot (0-1000 coordinates).",
        );
        continue;
      }
      lastShot = fresh;
      let cropImg, region;
      if (fresh.encoded && fresh.region) {
        cropImg = fresh.encoded;
        region = fresh.region;
      } else {
        const c = cropRegion(fresh.image, first.box);
        cropImg = toDataUrl(c.image, IMAGE_MAX_EDGE);
        region = c.region;
      }
      zoomCount++;
      activeRegion = region;
      pushResult(
        toolCall.id,
        `Close-up (${zoomCount}/${MAX_ZOOMS}). Use 0-1000 coordinates across THIS cropped image only. Send ONE action at a point in this image, or look to return to full window.`,
        cropImg,
        "Close-up crop (0-1000 within this crop only).",
      );
      continue;
    }

    // Non-streamed path: check EVERY step in the batch BEFORE executing step 1.
    if (!execState) {
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const resolved = s.ref ? itemsByRef.get(s.ref) : null;
        const risk = assessEffect(s, resolved, winText, itemsByRef);
        if (risk.risky && !o.allowRisky) {
          throw new Error(`risky step ${i + 1} (${risk.reason}); nothing executed — rerun with --allow-risky if intended`);
        }
      }

      if (o.dryRun) {
        log("dry run: nothing executed");
        return { ok: true, dryRun: true, actions: 0, rounds: round, proposed: steps, where: obs.where };
      }

      activeRegion = null;
      const needsCoords = steps.some((s) => s.x !== undefined || s.to_x !== undefined);
      if (needsCoords && !lastShot) lastShot = await takeShot(true);
      execState = { beforeShot: lastShot, outcomes: [], staleHit: null, lastCoordPt: null, lastScroll: null, invalidNote: null };

      let batchModal = null;
      let unsubBatch = null;
      if (steps.length > 1 && watchEnabled && typeof driver.subscribeWatch === "function") {
        try {
          unsubBatch = await driver.subscribeWatch((ev) => {
            if (!batchModal && MODAL_NOTIFICATIONS.has(ev?.notification)) batchModal = ev.notification;
          });
        } catch {}
      }
      try {
        for (let i = 0; i < steps.length; i++) {
          if (i > 0 && batchModal && !stepUsesDynamicLabel(steps[i])) {
            execState.staleHit = modalSkipMsg(i, batchModal);
            break;
          }
          const ok = await executeStep(steps[i], i, execState);
          if (!ok) break;
        }
      } finally {
        if (typeof unsubBatch === "function") await Promise.resolve(unsubBatch()).catch(() => {});
      }
    }

    const { beforeShot, outcomes, staleHit, lastCoordPt, lastScroll, invalidNote } = execState;
    const prevObs = obs;
    const wantShot = (visualActive || beforeShot) && o.vision !== "never";
    let { obs: nextObs, shot: nextShot } = await observeCombined(prevObs.sig, wantShot);
    const axChanged = nextObs.sig !== prevObs.sig;
    if (until && surfaceContains(nextObs, until)) {
      log(`done: matched "${until}" — ${totalActions} action(s) in ${secs()}s — ${JSON.stringify(nextObs.where)}`);
      return { ok: true, actions: totalActions, rounds: round, where: nextObs.where, summary: `matched "${until}"` };
    }
    if (o.vision === "auto" && nextObs.items.length === 0) visualActive = true;

    if (o.vision !== "never" && (visualActive || beforeShot) && !nextShot) nextShot = await takeShot(o.vision === "always");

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
    stuckStreak = !anyChange ? stuckStreak + 1 : 0;

    obs = nextObs;
    if (nextShot) lastShot = nextShot;

    // Model-declared completion cue: verified locally after a clean batch to skip the next LLM round.
    const expect = !staleHit && !invalidNote && !o.dryRun && typeof toolCall?.args?.expect === "string"
      ? toolCall.args.expect.trim() : "";
    if (!until && expect && anyChange && surfaceContains(nextObs, expect) && !surfaceContains(prevObs, expect)) {
      log(`done: verified "${expect}" — ${totalActions} action(s) in ${secs()}s — ${JSON.stringify(nextObs.where)}`);
      return { ok: true, actions: totalActions, rounds: round, where: nextObs.where, summary: `verified "${expect}"` };
    }

    if (stuckStreak >= STUCK_ROUNDS) {
      throw new Error(`the last ${STUCK_ROUNDS} rounds produced no visible or AX change after ${totalActions} action(s), ${secs()}s`);
    }

    const resultLines = [
      `Executed: ${outcomes.join("; ") || "(none)"}`,
      ...(staleHit ? [staleHit] : []),
      ...(invalidNote ? [invalidNote] : []),
      ...(pixelNote ? [pixelNote] : []),
      "",
      formatSurfaceDelta(prevObs, obs, o.values || [], Boolean(nextShot)),
    ];
    pushResult(toolCall.id, resultLines.join("\n"), shotToImg(nextShot), "Updated full-window screenshot (0-1000 coordinates).");
  }

  throw new Error(`step budget (${o.steps}) used up without done after ${totalActions} action(s), ${secs()}s`);
}
