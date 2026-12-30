import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, test } from "node:test";
import { createAxDaemon } from "../lib/daemon.mjs";

const MOCK_SERVE_JS = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const [cmd, ...rest] = req.args;
  if (cmd === "echo") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, out: rest.join(" ") + (req.stdin ? ":" + req.stdin : "") }) + "\\n");
  } else if (cmd === "emit-event") {
    process.stdout.write(JSON.stringify({ event: "ax-change", app: rest[0] || "App", notification: "AXTitleChanged" }) + "\\n");
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, out: "emitted" }) + "\\n");
  } else if (cmd === "fail") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, err: "stale ref 9" }) + "\\n");
  } else if (cmd === "crash") {
    process.stderr.write("boom\\n");
    process.exit(2);
  }
});
`;

function spawnMockServe(_bin, _args, opts) {
  return spawn(process.execPath, ["--input-type=module", "-e", MOCK_SERVE_JS], opts);
}

describe("createAxDaemon persistent NDJSON transport", () => {
  test("serializes calls, forwards stdin, surfaces errors, and closes cleanly", async () => {
    const d = createAxDaemon({ bin: "mock", spawnFn: spawnMockServe });
    try {
      const [a, b] = await Promise.all([
        d.call(["echo", "hello"]),
        d.call(["echo", "typed"], "secret-body"),
      ]);
      assert.equal(a, "hello");
      assert.equal(b, "typed:secret-body");
      await assert.rejects(() => d.call(["fail"]), /stale ref 9/);
      // Still alive after handled command error
      assert.equal(await d.call(["echo", "still-up"]), "still-up");
      // Unsolicited push events route to onEvent without disturbing call replies
      const seen = [];
      const unsub = d.onEvent((ev) => seen.push(ev));
      assert.equal(await d.call(["emit-event", "Settings"]), "emitted");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].event, "ax-change");
      assert.equal(seen[0].app, "Settings");
      unsub();
      assert.equal(await d.call(["emit-event", "Settings"]), "emitted");
      assert.equal(seen.length, 1);
    } finally {
      await d.close();
    }
    assert.equal(d.closed, true);
    await assert.rejects(() => d.call(["echo", "after"]), /closed/);
  });

  test("rejects pending call if daemon exits unexpectedly", async () => {
    const d = createAxDaemon({ bin: "mock", spawnFn: spawnMockServe });
    try {
      await assert.rejects(() => d.call(["crash"]), /exited.*boom/);
    } finally {
      await d.close();
    }
  });
});
