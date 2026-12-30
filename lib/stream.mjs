// Model-agnostic SSE stream client and incremental tool-call step parser.
//
// Works with:
// - Native Anthropic Messages API (`/v1/messages`, `stream: true`)
// - Any OpenAI-compatible Chat Completions endpoint (`/chat/completions`, `stream: true`)
// - Automatic fallback when a server replies with `application/json` instead of SSE
//
// StepStreamParser parses `{"steps":[{...},{...}]}` incrementally as JSON argument
// deltas arrive, firing onStep(step, index) the millisecond each step object closes.

// Incremental JSON object extractor for `"steps": [ { ... }, { ... } ]`.
export class StepStreamParser {
  constructor(onStep) {
    this.onStep = onStep || (() => {});
    this.raw = "";
    this.stepCount = 0;
    this._state = "seek_key"; // seek_key | after_key | in_array | in_step | done
    this._inString = false;
    this._escape = false;
    this._strBuf = "";
    this._rootDepth = 0;
    this._stepDepth = 0;
    this._stepBuf = "";
    this._pendingKey = "";
  }

  feed(chunk) {
    if (!chunk) return;
    this.raw += chunk;
    for (let i = 0; i < chunk.length; i++) this._push(chunk[i]);
  }

  _push(ch) {
    if (this._state === "done") return;

    if (this._state === "in_step") {
      this._stepBuf += ch;
      if (this._inString) {
        if (this._escape) { this._escape = false; return; }
        if (ch === "\\") { this._escape = true; return; }
        if (ch === '"') this._inString = false;
        return;
      }
      if (ch === '"') { this._inString = true; return; }
      if (ch === "{") { this._stepDepth++; return; }
      if (ch === "}") {
        this._stepDepth--;
        if (this._stepDepth === 0) {
          const text = this._stepBuf;
          this._stepBuf = "";
          this._state = "in_array";
          try {
            const parsed = JSON.parse(text);
            this.onStep(parsed, this.stepCount++);
          } catch {
            // Malformed step JSON will be caught by final JSON.parse validation.
          }
        }
      }
      return;
    }

    if (this._state === "in_array") {
      if (ch === "{") {
        this._state = "in_step";
        this._stepDepth = 1;
        this._stepBuf = "{";
        this._inString = false;
        this._escape = false;
      } else if (ch === "]") {
        this._state = "done";
      }
      return;
    }

    if (this._state === "after_key") {
      if (ch === "[") {
        this._state = "in_array";
      } else if (!/\s|:/.test(ch)) {
        // Key was `"steps"` at root but value wasn't an array; fall back cleanly.
        this._state = "done";
      }
      return;
    }

    // seek_key: find top-level `"steps"` property inside the root JSON object.
    if (this._inString) {
      if (this._escape) { this._escape = false; this._strBuf += ch; return; }
      if (ch === "\\") { this._escape = true; return; }
      if (ch === '"') {
        this._inString = false;
        if (this._rootDepth === 1) this._pendingKey = this._strBuf;
        this._strBuf = "";
        return;
      }
      this._strBuf += ch;
      return;
    }
    if (ch === '"') {
      this._inString = true;
      this._strBuf = "";
      return;
    }
    if (ch === ":" && this._rootDepth === 1 && this._pendingKey === "steps") {
      this._pendingKey = "";
      this._state = "after_key";
      return;
    }
    if (ch === "{" || ch === "[") {
      this._rootDepth++;
      this._pendingKey = "";
    } else if (ch === "}" || ch === "]") {
      this._rootDepth = Math.max(0, this._rootDepth - 1);
      this._pendingKey = "";
    }
  }

  finish() {
    try { return JSON.parse(this.raw); } catch { return null; }
  }
}

// Parse Server-Sent Events from a Web ReadableStream, invoking onEvent(eventName, dataStr).
async function readSse(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let eventName = "";
  let dataLines = [];

  const flush = () => {
    if (!dataLines.length) { eventName = ""; return; }
    const data = dataLines.join("\n");
    const ev = eventName;
    eventName = "";
    dataLines = [];
    onEvent(ev, data);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line) { flush(); continue; }
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
    }
    buf += decoder.decode();
    if (buf.trim()) {
      for (const rawLine of buf.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) eventName = rawLine.slice(6).trim();
        else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    flush();
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

// Fetch with retry on 429/503/529 (before streaming begins) and AbortSignal support.
async function fetchWithRetry(url, headers, body, { fetchFn = globalThis.fetch, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)), signal, label = "model" } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetchFn(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    if ([429, 503, 529].includes(r.status) && attempt < 2) {
      try { await r.body?.cancel?.(); } catch {}
      await sleepFn(500 << attempt);
      continue;
    }
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      throw new Error(`${label} HTTP ${r.status}: ${text.slice(0, 240)}`);
    }
    return r;
  }
  throw new Error(`${label}: exhausted retries`);
}

// Stream an Anthropic Messages API request with automatic JSON fallback.
export async function streamAnthropic(url, headers, body, { onStep, signal, fetchFn, sleepFn, label = "anthropic", parseJsonFallback } = {}) {
  const r = await fetchWithRetry(url, headers, { ...body, stream: true }, { fetchFn, sleepFn, signal, label });
  const ct = (r.headers?.get?.("content-type") || "").toLowerCase();
  if (!ct.includes("text/event-stream") || !r.body?.getReader) {
    const data = await r.json();
    return parseJsonFallback(data);
  }

  let text = "";
  let toolId = "";
  let toolName = "";
  let activeToolIndex = -1;
  const parser = new StepStreamParser(onStep);

  await readSse(r.body, (ev, data) => {
    if (!data || data === "[DONE]") return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const type = msg.type || ev;
    if (type === "error") {
      throw new Error(`${label} stream error: ${msg.error?.message || JSON.stringify(msg.error || msg)}`);
    }
    if (type === "content_block_start" && msg.content_block?.type === "tool_use" && msg.content_block.name === "desktop") {
      activeToolIndex = msg.index ?? 0;
      toolId = msg.content_block.id || "desktop_1";
      toolName = msg.content_block.name;
    } else if (type === "content_block_delta") {
      if (msg.delta?.type === "text_delta" && typeof msg.delta.text === "string") {
        text += msg.delta.text;
      } else if (msg.delta?.type === "input_json_delta" && (activeToolIndex < 0 || msg.index === activeToolIndex)) {
        parser.feed(msg.delta.partial_json || "");
      }
    }
  });

  if (toolName) {
    return {
      text,
      toolCall: { id: toolId || "desktop_1", name: toolName, args: parser.finish() },
      streamed: true,
    };
  }
  return { text, toolCall: null, streamed: true };
}

// Stream an OpenAI-compatible Chat Completions request with automatic JSON fallback.
export async function streamOpenAI(url, headers, body, { onStep, signal, fetchFn, sleepFn, label = "openai", parseJsonFallback } = {}) {
  const r = await fetchWithRetry(url, headers, { ...body, stream: true }, { fetchFn, sleepFn, signal, label });
  const ct = (r.headers?.get?.("content-type") || "").toLowerCase();
  if (!ct.includes("text/event-stream") || !r.body?.getReader) {
    const data = await r.json();
    return parseJsonFallback(data);
  }

  let text = "";
  let toolId = "";
  let toolName = "";
  let targetIndex = -1;
  const parser = new StepStreamParser(onStep);

  await readSse(r.body, (_ev, data) => {
    if (!data || data === "[DONE]") return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.error) {
      throw new Error(`${label} stream error: ${msg.error.message || JSON.stringify(msg.error)}`);
    }
    const delta = msg.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === "string") text += delta.content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        if (tc.function?.name === "desktop" || (targetIndex < 0 && idx === 0 && (tc.id || tc.function?.arguments))) {
          if (targetIndex < 0) targetIndex = idx;
        }
        if (idx !== targetIndex) continue;
        if (tc.id) toolId = tc.id;
        if (tc.function?.name) toolName = tc.function.name;
        if (tc.function?.arguments) parser.feed(tc.function.arguments);
      }
    }
  });

  if (toolName || parser.raw.trim()) {
    return {
      text,
      toolCall: { id: toolId || "desktop_1", name: toolName || "desktop", args: parser.finish() },
      streamed: true,
    };
  }
  return { text, toolCall: null, streamed: true };
}
