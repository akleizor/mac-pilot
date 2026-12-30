import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  cropRegion, decodePng, encodePng, mapFromCrop, normToWindow,
  parseShotOutput, patchChanged, resizeImage, scrollMoved, validZoomRegion,
} from "../lib/image.mjs";

function makeSolid(width, height, r, g, b, a = 255) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
  }
  return { width, height, rgba };
}

function paintRect(img, x0, y0, w, h, r, g, b) {
  for (let y = Math.max(0, y0); y < Math.min(img.height, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(img.width, x0 + w); x++) {
      const i = (y * img.width + x) * 4;
      img.rgba[i] = r; img.rgba[i + 1] = g; img.rgba[i + 2] = b; img.rgba[i + 3] = 255;
    }
  }
}

// Build a synthetic striped list whose rows have distinct colors so shift voting is unambiguous.
function makeStriped(width, height, shiftY = 0, shiftX = 0) {
  const img = makeSolid(width, height, 240, 240, 240);
  for (let y = 0; y < height; y++) {
    const srcY = y - shiftY;
    const band = Math.floor(srcY / 10);
    const inStripe = ((srcY % 10) + 10) % 10 < 4;
    if (!inStripe) continue;
    for (let x = 0; x < width; x++) {
      const srcX = x - shiftX;
      const r = ((band * 67 + Math.floor(srcX / 12) * 31) & 0xff);
      const g = ((band * 113 + Math.floor(srcX / 12) * 53) & 0xff);
      const b = ((band * 197 + Math.floor(srcX / 12) * 97) & 0xff);
      const i = (y * width + x) * 4;
      img.rgba[i] = r; img.rgba[i + 1] = g; img.rgba[i + 2] = b;
    }
  }
  return img;
}

// Construct a raw PNG with specific colorType and filter byte to verify all decoder branches.
function buildRawPng(width, height, colorType, filterByte, rowBytes) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, data) => {
    const buf = Buffer.alloc(12 + data.length);
    buf.writeUInt32BE(data.length, 0);
    buf.write(type, 4, 4, "ascii");
    data.copy(buf, 8);
    return buf;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType;
  const raw = Buffer.alloc(height * (rowBytes.length + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (rowBytes.length + 1)] = filterByte;
    rowBytes.copy(raw, y * (rowBytes.length + 1) + 1);
  }
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

describe("image.mjs PNG codec, crop/resize, and pixel verification", () => {
  test("encodePng -> decodePng round-trips exact RGBA pixels", () => {
    const img = makeSolid(32, 24, 10, 20, 30, 255);
    paintRect(img, 5, 6, 12, 8, 220, 120, 40);
    const decoded = decodePng(encodePng(img));
    assert.equal(decoded.width, 32);
    assert.equal(decoded.height, 24);
    assert.deepEqual(decoded.rgba, img.rgba);
  });

  for (const { id, colorType, row, expectRgba } of [
    { id: "rgb-none", colorType: 2, row: Buffer.from([10, 20, 30, 40, 50, 60]), expectRgba: [10, 20, 30, 255, 40, 50, 60, 255] },
    { id: "gray-none", colorType: 0, row: Buffer.from([90, 180]), expectRgba: [90, 90, 90, 255, 180, 180, 180, 255] },
    { id: "grayA-none", colorType: 4, row: Buffer.from([70, 200, 150, 100]), expectRgba: [70, 70, 70, 200, 150, 150, 150, 100] },
  ]) {
    test(`decodePng supports ${id}`, () => {
      const png = buildRawPng(2, 1, colorType, 0, row);
      const out = decodePng(png);
      assert.deepEqual([...out.rgba], expectRgba);
    });
  }

  test("decodePng rejects non-PNG and truncated inputs", () => {
    assert.throws(() => decodePng(Buffer.from("not a png")), /valid PNG/);
    const valid = encodePng(makeSolid(4, 4, 1, 2, 3));
    assert.throws(() => decodePng(valid.subarray(0, 20)), /truncated|valid PNG/);
  });

  test("resizeImage downsamples only above maxEdge", () => {
    const small = makeSolid(100, 60, 50, 100, 150);
    assert.equal(resizeImage(small, 200), small);
    const big = makeSolid(200, 100, 50, 100, 150);
    const scaled = resizeImage(big, 100);
    assert.equal(scaled.width, 100);
    assert.equal(scaled.height, 50);
    assert.equal(scaled.rgba[0], 50);
    assert.equal(scaled.rgba[1], 100);
  });

  test("cropRegion + mapFromCrop + normToWindow preserve exact target location", () => {
    const img = makeSolid(1000, 500, 0, 0, 0);
    // Paint a single bright target at full-image pixel (350, 200) -> normalized (350, 400).
    paintRect(img, 345, 195, 10, 10, 255, 0, 0);
    const box = { x: 200, y: 200, w: 300, h: 400 };
    assert.equal(validZoomRegion(box), true);
    const { image: crop, region } = cropRegion(img, box);
    assert.equal(crop.width, 300);
    assert.equal(crop.height, 200);
    // Target centre is at crop-local (150, 100) -> crop-normalized (500, 500).
    const fullPt = mapFromCrop({ x: 500, y: 500 }, region);
    assert.ok(Math.abs(fullPt.x - 350) <= 1);
    assert.ok(Math.abs(fullPt.y - 400) <= 1);
    const winPt = normToWindow(fullPt, { winW: 500, winH: 250 });
    assert.equal(winPt.x, 175);
    assert.equal(winPt.y, 100);
  });

  test("parseShotOutput parses Retina and 1x output and rejects garbage", () => {
    assert.deepEqual(
      parseShotOutput("saved 2560x1600 /tmp/a.png (window 1280x800 points)"),
      { imgW: 2560, imgH: 1600, winW: 1280, winH: 800 },
    );
    assert.throws(() => parseShotOutput("something else"), /unexpected shot output/);
  });

  test("patchChanged detects change inside target patch and ignores distant changes", () => {
    const a = makeSolid(200, 200, 30, 30, 30);
    const b = makeSolid(200, 200, 30, 30, 30);
    assert.equal(patchChanged(a, b, { x: 500, y: 500 }).changed, false);

    // Paint far away from (200, 200): patch around (200, 200) stays unchanged.
    paintRect(b, 160, 160, 30, 30, 240, 240, 240);
    assert.equal(patchChanged(a, b, { x: 200, y: 200 }).changed, false);
    assert.equal(patchChanged(a, b, { x: 850, y: 850 }).changed, true);
  });

  for (const { id, shiftY, shiftX, direction, expectMoved } of [
    { id: "scroll-down-verified", shiftY: -24, shiftX: 0, direction: "down", expectMoved: true },
    { id: "scroll-up-verified", shiftY: 24, shiftX: 0, direction: "up", expectMoved: true },
    { id: "scroll-static-not-moved", shiftY: 0, shiftX: 0, direction: "down", expectMoved: false },
    { id: "scroll-wrong-direction", shiftY: 24, shiftX: 0, direction: "down", expectMoved: false },
    { id: "scroll-right-verified", shiftY: 0, shiftX: -20, direction: "right", expectMoved: true },
  ]) {
    test(`scrollMoved: ${id}`, () => {
      const before = makeStriped(160, 180, 0, 0);
      const after = makeStriped(160, 180, shiftY, shiftX);
      const res = scrollMoved(before, after, { x: 500, y: 500, direction });
      assert.equal(res.moved, expectMoved);
    });
  }
});
