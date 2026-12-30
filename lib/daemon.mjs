// Persistent `macpilot-ax serve` daemon client over stdin/stdout NDJSON.
// Eliminates per-action Swift process startup (~80-150 ms/call) for `macpilot flow`
// while preserving strict ordering and RAII cleanup via close().
import { spawn } from "node:child_process";

export function createAxDaemon({ bin, env = process.env, spawnFn = spawn, timeoutMs = 15000 } = {}) {
  const child = spawnFn(bin, ["serve"], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  let nextId = 1;
  let closed = false;
  let buf = "";
  let stderrBuf = "";
  const pending = new Map(); // id -> { resolve, reject, timer }
  const eventListeners = new Set();
  let queue = Promise.resolve();

  const rejectAll = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => { stderrBuf = (stderrBuf + chunk).slice(-2048); });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id === undefined && msg.event) {
        for (const fn of eventListeners) {
          try { fn(msg); } catch {}
        }
        continue;
      }
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve((msg.out || "").trim());
      else entry.reject(new Error(msg.err || "macpilot-ax serve command failed"));
    }
  });

  child.on("error", (err) => {
    closed = true;
    rejectAll(new Error(`macpilot-ax daemon error: ${err.message}`));
  });

  child.on("close", (code, sig) => {
    closed = true;
    if (pending.size) {
      const detail = stderrBuf.trim() ? `: ${stderrBuf.trim()}` : "";
      rejectAll(new Error(`macpilot-ax daemon exited (${sig || code})${detail}`));
    }
  });

  function sendOnce(args, stdin = "") {
    if (closed) return Promise.reject(new Error("macpilot-ax daemon is closed"));
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`macpilot-ax daemon timed out after ${timeoutMs}ms (${args[0] || ""})`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, args, stdin }) + "\n");
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
  }

  // Serialized call queue ensures AX reads/writes on the target app never interleave.
  function call(args, stdin = "") {
    const run = queue.then(() => sendOnce(args, stdin));
    queue = run.catch(() => {});
    return run;
  }

  function onEvent(fn) {
    eventListeners.add(fn);
    return () => { eventListeners.delete(fn); };
  }

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    eventListeners.clear();
    rejectAll(new Error("macpilot-ax daemon closed"));
    return new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        resolve();
      }, 1000);
      killTimer.unref?.();
      child.once("close", () => { clearTimeout(killTimer); resolve(); });
      try { child.stdin.end(); } catch {}
      try { child.kill("SIGTERM"); } catch { clearTimeout(killTimer); resolve(); }
    });
  }

  return { call, onEvent, close, get closed() { return closed; } };
}
