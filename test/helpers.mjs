export function makeSolid(width, height, r, g, b, a = 255) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
  }
  return { width, height, rgba };
}

export function paintRect(img, x0, y0, w, h, r, g, b) {
  for (let y = Math.max(0, y0); y < Math.min(img.height, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(img.width, x0 + w); x++) {
      const i = (y * img.width + x) * 4;
      img.rgba[i] = r; img.rgba[i + 1] = g; img.rgba[i + 2] = b; img.rgba[i + 3] = 255;
    }
  }
}

// Build a synthetic striped list whose rows have distinct colors so shift voting is unambiguous.
export function makeStriped(width, height, shiftY = 0, shiftX = 0) {
  const img = makeSolid(width, height, 240, 240, 240);
  for (let y = 0; y < height; y++) {
    const srcY = y - shiftY;
    const band = Math.floor(srcY / 10);
    if (((srcY % 10) + 10) % 10 >= 4) continue;
    for (let x = 0; x < width; x++) {
      const srcX = x - shiftX;
      const i = (y * width + x) * 4;
      img.rgba[i] = (band * 67 + Math.floor(srcX / 12) * 31) & 0xff;
      img.rgba[i + 1] = (band * 113 + Math.floor(srcX / 12) * 53) & 0xff;
      img.rgba[i + 2] = (band * 197 + Math.floor(srcX / 12) * 97) & 0xff;
    }
  }
  return img;
}

// Build a fake SSE Response whose pull hook fires before each chunk is enqueued.
export function sseResponse(events, { signal, onPull } = {}) {
  const enc = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new ReadableStream({
      async pull(controller) {
        if (signal?.aborted) { controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
        if (i >= events.length) { controller.close(); return; }
        const idx = i++;
        if (onPull) await onPull(idx, events[idx]);
        if (signal?.aborted) { controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
        controller.enqueue(enc.encode(events[idx]));
      },
    }, { highWaterMark: 0 }),
  };
}
