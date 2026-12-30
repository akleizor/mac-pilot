import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { StepStreamParser, streamAnthropic, streamOpenAI } from "../lib/stream.mjs";

function sseResponse(events, { onChunk, signal } = {}) {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) { controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
      if (i >= events.length) { controller.close(); return; }
      const ev = events[i++];
      if (onChunk) await onChunk(i - 1, ev);
      if (signal?.aborted) { controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
      controller.enqueue(enc.encode(ev));
    },
  });
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body,
  };
}

describe("StepStreamParser incremental JSON step extraction", () => {
  test("extracts steps incrementally across arbitrary 1-byte chunks with escaped strings and braces", () => {
    const seen = [];
    const p = new StepStreamParser((step, idx) => seen.push({ idx, step }));
    const payload = JSON.stringify({
      meta: { note: "ignore {braces} before steps" },
      steps: [
        { action: "type", ref: "1", text: 'hello "world" {a:1} \\\\', effect: "none" },
        { action: "click", ref: "2", effect: "none" },
        { action: "key", combo: "return", effect: "none" },
      ],
    });
    for (let i = 0; i < payload.length; i++) p.feed(payload[i]);
    assert.equal(seen.length, 3);
    assert.deepEqual(seen.map((x) => x.idx), [0, 1, 2]);
    assert.equal(seen[0].step.text, 'hello "world" {a:1} \\\\');
    assert.equal(seen[1].step.action, "click");
    assert.equal(seen[2].step.combo, "return");
    assert.equal(p.finish().steps.length, 3);
  });

  test("emits step 0 before step 1 bytes arrive", () => {
    const seen = [];
    const p = new StepStreamParser((step, idx) => seen.push({ idx, step }));
    p.feed('{"steps":[{"action":"click","ref":"9","effect":"none"},');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].step.ref, "9");
    p.feed('{"action":"click","ref":"7","effect":"none"}]}');
    assert.equal(seen.length, 2);
    assert.equal(seen[1].step.ref, "7");
  });
});

describe("streamAnthropic and streamOpenAI", () => {
  test("streamAnthropic streams tool input_json_delta and emits steps incrementally", async () => {
    const emitted = [];
    const events = [
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "desktop" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"steps":[{"action":"click","ref":"1","effect":"none"},' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"action":"key","combo":"return","effect":"none"}]}' } })}\n\n`,
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    ];
    let step1SeenBeforeChunk2 = false;
    const fetchFn = async (_u, opts) => sseResponse(events, {
      signal: opts.signal,
      onChunk: (idx) => { if (idx === 2) step1SeenBeforeChunk2 = emitted.length === 1; },
    });
    const res = await streamAnthropic("https://api.example/v1/messages", {}, { model: "m" }, {
      fetchFn,
      onStep: (s, i) => emitted.push({ i, s }),
      parseJsonFallback: (d) => d,
    });
    assert.equal(step1SeenBeforeChunk2, true);
    assert.equal(emitted.length, 2);
    assert.equal(res.toolCall.id, "tu_1");
    assert.equal(res.toolCall.args.steps.length, 2);
  });

  test("streamOpenAI streams delta.tool_calls and falls back on application/json + 429 retry", async () => {
    const emitted = [];
    const events = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "desktop", arguments: '{"steps":[{"action":"click","ref":"2","effect":"none"}]}' } }] } }] })}\n\n`,
      `data: [DONE]\n\n`,
    ];
    let calls = 0;
    const fetchFn = async (_u, opts) => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, text: async () => "rate limit" };
      return sseResponse(events, { signal: opts.signal });
    };
    const res = await streamOpenAI("https://api.example/v1/chat/completions", {}, { model: "m" }, {
      fetchFn,
      sleepFn: async () => {},
      onStep: (s) => emitted.push(s),
      parseJsonFallback: (d) => d,
    });
    assert.equal(calls, 2);
    assert.equal(emitted.length, 1);
    assert.equal(res.toolCall.id, "call_9");

    // Non-SSE JSON response falls back cleanly
    const jsonRes = await streamOpenAI("https://api.example/v1/chat/completions", {}, { model: "m" }, {
      fetchFn: async () => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => ({ fallback: true }) }),
      parseJsonFallback: (d) => ({ parsed: d.fallback }),
    });
    assert.deepEqual(jsonRes, { parsed: true });
  });
});
