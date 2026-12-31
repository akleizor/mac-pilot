// Pure-JS PNG codec, crop/resize, coordinate mapping and local pixel verification
// (zero external dependencies; standard-library node:zlib only).
// Used by lib/agent.mjs for close-up zoom, staleness detection and click/scroll checks.
import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Default full-window navigation capture (compact JPEG) and crisp close-up zoom quality.
export const IMAGE_MAX_EDGE = 1024;
export const IMAGE_QUALITY = 0.65;
export const ZOOM_QUALITY = 0.80;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// decodePng decodes an 8-bit non-interlaced PNG (Gray, RGB, GrayA or RGBA) into RGBA pixels.
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG))
    throw new Error("not a valid PNG buffer");
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  for (let off = 8; off + 12 <= buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const dataStart = off + 8, dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error(`truncated PNG chunk ${type}`);
    if (type === "IHDR") {
      if (len < 13) throw new Error("truncated IHDR");
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === "IDAT") {
      idat.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    off = dataEnd + 4;
  }
  if (!width || !height) throw new Error("missing IHDR dimensions");
  if (bitDepth !== 8 || interlace !== 0)
    throw new Error(`unsupported PNG format (bitDepth=${bitDepth}, interlace=${interlace})`);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!bpp) throw new Error(`unsupported PNG colorType=${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) throw new Error("truncated PNG pixel data");
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    const filter = raw[rowOff];
    for (let i = 0; i < stride; i++) {
      const x = raw[rowOff + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = y > 0 ? prev[i] : 0;
      const c = y > 0 && i >= bpp ? prev[i - bpp] : 0;
      if (filter === 0) cur[i] = x;
      else if (filter === 1) cur[i] = (x + a) & 0xff;
      else if (filter === 2) cur[i] = (x + b) & 0xff;
      else if (filter === 3) cur[i] = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) cur[i] = (x + paeth(a, b, c)) & 0xff;
      else throw new Error(`unknown PNG filter ${filter}`);
    }
    const outRow = y * width * 4;
    if (colorType === 6) {
      rgba.set(cur, outRow);
    } else if (colorType === 2) {
      for (let x = 0, si = 0, di = outRow; x < width; x++, si += 3, di += 4) {
        rgba[di] = cur[si]; rgba[di + 1] = cur[si + 1]; rgba[di + 2] = cur[si + 2]; rgba[di + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0, si = 0, di = outRow; x < width; x++, si += 2, di += 4) {
        rgba[di] = rgba[di + 1] = rgba[di + 2] = cur[si]; rgba[di + 3] = cur[si + 1];
      }
    } else {
      for (let x = 0, di = outRow; x < width; x++, di += 4) {
        rgba[di] = rgba[di + 1] = rgba[di + 2] = cur[x]; rgba[di + 3] = 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, rgba };
}

function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// encodePng encodes an RGBA image into a compact 8-bit PNG buffer (Sub filter + deflate level 3).
export function encodePng({ width, height, rgba }) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const stride = width * 4;
  const filtered = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const src = y * stride, dst = y * (stride + 1);
    filtered[dst] = 1; // Sub filter: compact on UI flat regions, very fast
    for (let i = 0; i < 4; i++) filtered[dst + 1 + i] = rgba[src + i];
    for (let i = 4; i < stride; i++) filtered[dst + 1 + i] = (rgba[src + i] - rgba[src + i - 4]) & 0xff;
  }
  const compressed = deflateSync(filtered, { level: 3 });
  return Buffer.concat([PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("IDAT", compressed), pngChunk("IEND", Buffer.alloc(0))]);
}

// resizeImage downsamples img so its longer edge is at most maxEdge using area averaging.
export function resizeImage(img, maxEdge = IMAGE_MAX_EDGE) {
  const { width, height, rgba } = img;
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return img;
  const scale = maxEdge / longest;
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(w * h * 4);
  const rx = width / w, ry = height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * ry), y1 = Math.min(height, Math.max(y0 + 1, Math.ceil((y + 1) * ry)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * rx), x1 = Math.min(width, Math.max(x0 + 1, Math.ceil((x + 1) * rx)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * width + sx) * 4;
          r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; a += rgba[i + 3]; n++;
        }
      }
      const di = (y * w + x) * 4;
      out[di] = Math.round(r / n); out[di + 1] = Math.round(g / n);
      out[di + 2] = Math.round(b / n); out[di + 3] = Math.round(a / n);
    }
  }
  return { width: w, height: h, rgba: out };
}

export function toDataUrl(img, maxEdge = IMAGE_MAX_EDGE) {
  const scaled = resizeImage(img, maxEdge);
  const b64 = encodePng(scaled).toString("base64");
  return { base64: b64, mediaType: "image/png", dataUrl: `data:image/png;base64,${b64}` };
}

// validZoomRegion checks a 0..1000 close-up box: integer coordinates, 10..500 size, inside window.
export function validZoomRegion(box) {
  if (!box || typeof box !== "object") return false;
  const { x, y, w, h } = box;
  return [x, y, w, h].every((v) => Number.isInteger(v)) &&
    x >= 0 && y >= 0 && w >= 10 && h >= 10 && w <= 500 && h <= 500 &&
    x + w <= 1000 && y + h <= 1000;
}

// cropRegion crops a 0..1000 normalized box out of img and returns the exact cropped image
// plus the exact normalized region after pixel rounding (so crop-local coordinates map back cleanly).
export function cropRegion(img, box) {
  if (!validZoomRegion(box)) throw new Error("invalid zoom region (need integers x,y>=0, 10<=w,h<=500, x+w<=1000, y+h<=1000)");
  const { width, height, rgba } = img;
  const px = Math.min(width - 1, Math.max(0, Math.floor((box.x * width) / 1000)));
  const py = Math.min(height - 1, Math.max(0, Math.floor((box.y * height) / 1000)));
  const pw = Math.min(width - px, Math.max(1, Math.ceil((box.w * width) / 1000)));
  const ph = Math.min(height - py, Math.max(1, Math.ceil((box.h * height) / 1000)));
  const out = new Uint8Array(pw * ph * 4);
  for (let row = 0; row < ph; row++) {
    const s = ((py + row) * width + px) * 4;
    out.set(rgba.subarray(s, s + pw * 4), row * pw * 4);
  }
  return {
    image: { width: pw, height: ph, rgba: out },
    region: { x: (px * 1000) / width, y: (py * 1000) / height, w: (pw * 1000) / width, h: (ph * 1000) / height },
  };
}

// mapFromCrop maps a 0..1000 point inside a cropped close-up back to 0..1000 full-window coordinates.
export function mapFromCrop(pt, region) {
  const clamp = (v) => Math.max(0, Math.min(1000, v));
  return {
    x: clamp(region.x + (clamp(pt.x) / 1000) * region.w),
    y: clamp(region.y + (clamp(pt.y) / 1000) * region.h),
  };
}

// normToWindow maps a 0..1000 normalized point to integer window-local points for `macpilot click --at`.
export function normToWindow(pt, win) {
  const x = Math.max(0, Math.min(win.winW - 1, Math.round((pt.x * win.winW) / 1000)));
  const y = Math.max(0, Math.min(win.winH - 1, Math.round((pt.y * win.winH) / 1000)));
  return { x, y };
}

// parseShotOutput parses `ax shot`'s line: "saved 2560x1600 /path.png (window 1280x800 points)".
export function parseShotOutput(line) {
  const m = String(line || "").match(/saved\s+\d+x\d+\s+.+?\(window\s+(\d+)x(\d+)\s+points\)/);
  if (!m) throw new Error(`unexpected shot output: ${line}`);
  return { winW: +m[1], winH: +m[2] };
}

// patchChanged checks whether pixels inside a normalized 0..1000 box (or a 240x108 patch
// centred on a normalized point {x, y}) changed visibly between before and after.
// Used both for click outcome verification and close-up zoom staleness checks.
export function patchChanged(before, after, target) {
  if (!before || !after) return { changed: true, diffRatio: 1, meanDiff: 255 };
  if (before.width !== after.width || before.height !== after.height)
    return { changed: true, diffRatio: 1, meanDiff: 255 };
  const { width, height } = before;
  let bx, by, bw, bh;
  if (target && target.w !== undefined && target.h !== undefined) {
    bx = target.x; by = target.y; bw = target.w; bh = target.h;
  } else if (target && target.x !== undefined && target.y !== undefined) {
    bw = 240; bh = 108;
    bx = Math.max(0, Math.min(1000 - bw, target.x - bw / 2));
    by = Math.max(0, Math.min(1000 - bh, target.y - bh / 2));
  } else {
    bx = 0; by = 0; bw = 1000; bh = 1000;
  }
  const x0 = Math.max(0, Math.floor((bx * width) / 1000));
  const y0 = Math.max(0, Math.floor((by * height) / 1000));
  const x1 = Math.min(width, Math.max(x0 + 1, Math.ceil(((bx + bw) * width) / 1000)));
  const y1 = Math.min(height, Math.max(y0 + 1, Math.ceil(((by + bh) * height) / 1000)));
  const stepX = Math.max(1, Math.floor((x1 - x0) / 120));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 80));
  let total = 0, hits = 0, sumDiff = 0;
  for (let y = y0; y < y1; y += stepY) {
    for (let x = x0; x < x1; x += stepX) {
      const i = (y * width + x) * 4;
      const d = Math.abs(before.rgba[i] - after.rgba[i]) +
        Math.abs(before.rgba[i + 1] - after.rgba[i + 1]) +
        Math.abs(before.rgba[i + 2] - after.rgba[i + 2]);
      sumDiff += d / 3;
      if (d > 36) hits++;
      total++;
    }
  }
  if (!total) return { changed: false, diffRatio: 0, meanDiff: 0 };
  const diffRatio = hits / total, meanDiff = sumDiff / total;
  return { changed: diffRatio >= 0.015 || meanDiff >= 4, diffRatio, meanDiff };
}

// scrollMoved verifies a scroll by sampling strips near (x, y) and voting on row/column
// displacement between before and after (inspired by OpenSky's column-voting outcome check, MIT).
// Returns { moved: true|false|null, shift } (null = whole pane changed incoherently, e.g. page nav).
export function scrollMoved(before, after, { x = 500, y = 500, direction = "down" } = {}) {
  if (!before || !after || before.width !== after.width || before.height !== after.height)
    return { moved: null, shift: 0 };
  const { width, height } = before;
  if (width < 24 || height < 24) return { moved: null, shift: 0 };

  const vertical = direction === "down" || direction === "up";
  // Scrolling down shifts visible content upward (negative pixel delta); scrolling right shifts left.
  const expectedSign = direction === "down" || direction === "right" ? -1 : 1;
  const span = vertical ? height : width;
  const cross = vertical ? width : height;
  const centerCross = Math.round(((vertical ? x : y) * (cross - 1)) / 1000);
  const halfCross = Math.max(8, Math.floor(cross * 0.25));
  const stripOffsets = [-0.6, -0.3, 0, 0.3, 0.6].map((f) =>
    Math.max(2, Math.min(cross - 6, Math.round(centerCross + f * halfCross))));

  // Build 1D RGB strip signature along the scroll axis for each strip.
  const stripSig = (img, cPos) => {
    const sig = new Uint8Array(span * 3);
    const wStrip = 4;
    for (let s = 0; s < span; s++) {
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < wStrip; k++) {
        const px = vertical ? cPos + k : s;
        const py = vertical ? s : cPos + k;
        const i = (py * width + px) * 4;
        r += img.rgba[i]; g += img.rgba[i + 1]; b += img.rgba[i + 2];
      }
      sig[s * 3] = r >> 2; sig[s * 3 + 1] = g >> 2; sig[s * 3 + 2] = b >> 2;
    }
    return sig;
  };

  const diff3 = (a, i, b, j) =>
    Math.abs(a[i * 3] - b[j * 3]) + Math.abs(a[i * 3 + 1] - b[j * 3 + 1]) + Math.abs(a[i * 3 + 2] - b[j * 3 + 2]);

  // Match a 3-pixel vertical/horizontal window so single flat lines don't false-match everywhere.
  const winDiff = (a, i, b, j) =>
    diff3(a, i - 1, b, j - 1) + diff3(a, i, b, j) + diff3(a, i + 1, b, j + 1);

  const maxShift = Math.min(Math.floor(span * 0.6), 400);
  const stride = Math.max(2, Math.floor(span / 120));
  const votes = new Map();
  let changedRows = 0, matchedRows = 0, sampledRows = 0;

  for (const cPos of stripOffsets) {
    const a = stripSig(before, cPos), b = stripSig(after, cPos);
    for (let s = 2; s < span - 2; s += stride) {
      // Skip flat uniform regions (local gradient near zero).
      if (diff3(a, s, a, s - 1) + diff3(a, s, a, s + 1) < 18) continue;
      sampledRows++;
      if (winDiff(a, s, b, s) < 36) continue; // unchanged at same spot
      changedRows++;
      let bestD = 0, bestErr = Infinity, secondErr = Infinity;
      const lo = Math.max(1, s - maxShift), hi = Math.min(span - 2, s + maxShift);
      for (let t = lo; t <= hi; t++) {
        if (Math.abs(t - s) < 3) continue;
        const err = winDiff(a, s, b, t);
        if (err < bestErr) { secondErr = bestErr; bestErr = err; bestD = t - s; }
        else if (err < secondErr) secondErr = err;
      }
      // Require both a close match and distinctiveness over repeating lines.
      if (bestErr <= 36 && secondErr >= bestErr + 12) {
        matchedRows++;
        const bucket = Math.round(bestD / 2) * 2;
        votes.set(bucket, (votes.get(bucket) || 0) + 1);
      }
    }
  }

  if (changedRows < 3) return { moved: false, shift: 0 };
  let topBucket = 0, topVotes = 0;
  for (const [bucket, count] of votes) {
    if (count > topVotes) { topVotes = count; topBucket = bucket; }
  }
  // Combine immediate neighbor buckets (+/-2px) to absorb rounding jitter.
  const clusterVotes = (votes.get(topBucket) || 0) + (votes.get(topBucket - 2) || 0) + (votes.get(topBucket + 2) || 0);
  if (clusterVotes >= Math.max(3, Math.floor(changedRows * 0.25)) && topBucket * expectedSign > 0)
    return { moved: true, shift: topBucket };
  if (matchedRows < changedRows * 0.15 && sampledRows > 0 && changedRows > sampledRows * 0.8)
    return { moved: null, shift: 0 }; // whole pane changed incoherently
  return { moved: false, shift: 0 };
}
