/**
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Adapted for Eren from google/artemis (commit 351ca8422f7b5b54e80a9c1ce03a222e02415b6b):
 * - artemis/utils/image_diff.py
 *
 * Pure Node.js PNG grayscale decoder + status/navigation bar masking + ROI diff
 * using `node:zlib` (zero native OpenCV / Python dependencies).
 */

import zlib from "node:zlib";
import type { AndroidUiDiffSummary } from "./types";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface GrayscaleRaster {
  width: number;
  height: number;
  pixels: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes standard non-interlaced 8-bit PNG buffers into an 8-bit grayscale raster.
 */
export function decodePngToGrayscale(pngBuffer: Buffer): GrayscaleRaster | null {
  try {
    if (!pngBuffer || pngBuffer.length < 33) return null;
    if (!pngBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;

    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let palette: Buffer | null = null;
    const idatChunks: Buffer[] = [];

    while (offset + 8 <= pngBuffer.length) {
      const length = pngBuffer.readUInt32BE(offset);
      const chunkType = pngBuffer.subarray(offset + 4, offset + 8).toString("ascii");
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > pngBuffer.length) break;
      const chunkData = pngBuffer.subarray(dataStart, dataEnd);

      if (chunkType === "IHDR") {
        width = chunkData.readUInt32BE(0);
        height = chunkData.readUInt32BE(4);
        bitDepth = chunkData[8] ?? 8;
        colorType = chunkData[9] ?? 6;
        interlace = chunkData[12] ?? 0;
      } else if (chunkType === "PLTE") {
        palette = chunkData;
      } else if (chunkType === "IDAT") {
        idatChunks.push(chunkData);
      } else if (chunkType === "IEND") {
        break;
      }
      offset = dataEnd + 4;
    }

    if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0 || idatChunks.length === 0) {
      return null;
    }

    const channels =
      colorType === 0
        ? 1
        : colorType === 2
          ? 3
          : colorType === 3
            ? 1
            : colorType === 4
              ? 2
              : colorType === 6
                ? 4
                : 0;
    if (channels === 0) return null;

    const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
    const stride = width * channels;
    const expectedSize = (stride + 1) * height;
    if (inflated.length < expectedSize) return null;

    const recon = new Uint8Array(width * height * channels);
    const prevRow = new Uint8Array(stride);
    const currRow = new Uint8Array(stride);

    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * (stride + 1);
      const filterType = inflated[rowOffset] ?? 0;
      for (let i = 0; i < stride; i += 1) {
        const raw = inflated[rowOffset + 1 + i] ?? 0;
        const left = i >= channels ? currRow[i - channels]! : 0;
        const up = prevRow[i]!;
        const upLeft = i >= channels ? prevRow[i - channels]! : 0;
        let val = raw;
        if (filterType === 1) {
          val = (raw + left) & 0xff;
        } else if (filterType === 2) {
          val = (raw + up) & 0xff;
        } else if (filterType === 3) {
          val = (raw + ((left + up) >> 1)) & 0xff;
        } else if (filterType === 4) {
          val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
        }
        currRow[i] = val;
      }
      recon.set(currRow, y * stride);
      prevRow.set(currRow);
    }

    const gray = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i += 1) {
      const base = i * channels;
      if (colorType === 0 || colorType === 4) {
        gray[i] = recon[base]!;
      } else if (colorType === 3 && palette) {
        const idx = (recon[base] ?? 0) * 3;
        const r = palette[idx] ?? 0;
        const g = palette[idx + 1] ?? 0;
        const b = palette[idx + 2] ?? 0;
        gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      } else {
        const r = recon[base] ?? 0;
        const g = recon[base + 1] ?? 0;
        const b = recon[base + 2] ?? 0;
        gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      }
    }

    return { width, height, pixels: gray };
  } catch {
    return null;
  }
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a valid RGBA PNG buffer in pure Node for diagnostics or deterministic tests.
 */
export function createSyntheticPngBuffer(
  width: number,
  height: number,
  fill: { r: number; g: number; b: number; a?: number },
  rect?: { x: number; y: number; w: number; h: number; r: number; g: number; b: number },
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      const inRect =
        rect &&
        x >= rect.x &&
        x < rect.x + rect.w &&
        y >= rect.y &&
        y < rect.y + rect.h;
      raw[p] = inRect ? rect.r : fill.r;
      raw[p + 1] = inRect ? rect.g : fill.g;
      raw[p + 2] = inRect ? rect.b : fill.b;
      raw[p + 3] = fill.a ?? 255;
    }
  }

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function computeRegionDiffRatio(
  a: GrayscaleRaster,
  b: GrayscaleRaster,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  threshold = 24,
): number {
  const startX = Math.max(0, Math.min(a.width, x1));
  const endX = Math.max(startX + 1, Math.min(a.width, x2));
  const startY = Math.max(0, Math.min(a.height, y1));
  const endY = Math.max(startY + 1, Math.min(a.height, y2));

  let changed = 0;
  let total = 0;
  for (let y = startY; y < endY; y += 1) {
    const rowOffset = y * a.width;
    for (let x = startX; x < endX; x += 1) {
      const idx = rowOffset + x;
      const diff = Math.abs((a.pixels[idx] ?? 0) - (b.pixels[idx] ?? 0));
      if (diff >= threshold) changed += 1;
      total += 1;
    }
  }
  return total > 0 ? changed / total : 0;
}

/**
 * Checks whether the Android screen changed meaningfully after an action.
 * Masks Android status bar (top 10%) and navigation bar (bottom 5%) to prevent
 * clock ticks or battery updates from creating false positives.
 */
export function checkUiChange(input: {
  beforeBase64: string;
  afterBase64: string;
  action: string;
  pixelCoordinates?: [number, number];
  fullScreenThreshold?: number;
  roiThreshold?: number;
}): AndroidUiDiffSummary {
  const fullThreshold = input.fullScreenThreshold ?? 0.0005;
  const roiThreshold = input.roiThreshold ?? 0.04;

  const bufBefore = Buffer.from(input.beforeBase64, "base64");
  const bufAfter = Buffer.from(input.afterBase64, "base64");
  if (bufBefore.equals(bufAfter)) {
    return {
      verifiedChanged: false,
      globalChangeRatio: 0,
      roiChangeRatio: input.pixelCoordinates ? 0 : null,
      reason: "Identical screenshot bytes before and after action.",
    };
  }

  const grayBefore = decodePngToGrayscale(bufBefore);
  const grayAfter = decodePngToGrayscale(bufAfter);
  if (
    !grayBefore ||
    !grayAfter ||
    grayBefore.width !== grayAfter.width ||
    grayBefore.height !== grayAfter.height
  ) {
    return {
      verifiedChanged: true,
      globalChangeRatio: 1,
      roiChangeRatio: null,
      reason: "Screenshot bytes changed (non-PNG or dimension transition detected).",
    };
  }

  const w = grayBefore.width;
  const h = grayBefore.height;
  const topCrop = Math.floor(h * 0.1);
  const bottomCrop = Math.floor(h * 0.05);

  const globalChangeRatio = computeRegionDiffRatio(
    grayBefore,
    grayAfter,
    0,
    topCrop,
    w,
    Math.max(topCrop + 1, h - bottomCrop),
    24,
  );

  let roiChangeRatio: number | null = null;
  if (input.pixelCoordinates && input.action !== "swipe" && input.action !== "scroll") {
    const [cx, cy] = input.pixelCoordinates;
    const refDiag = Math.hypot(1080, 2400);
    const curDiag = Math.hypot(w, h);
    const roiRadius = Math.max(15, Math.round(50 * (curDiag / refDiag)));
    roiChangeRatio = computeRegionDiffRatio(
      grayBefore,
      grayAfter,
      cx - roiRadius,
      cy - roiRadius,
      cx + roiRadius,
      cy + roiRadius,
      20,
    );
    if (roiChangeRatio > roiThreshold) {
      return {
        verifiedChanged: true,
        globalChangeRatio,
        roiChangeRatio,
        reason: `Target ROI changed (${(roiChangeRatio * 100).toFixed(2)}% > ${(roiThreshold * 100).toFixed(2)}%).`,
      };
    }
  }

  const verifiedChanged = globalChangeRatio > fullThreshold;
  return {
    verifiedChanged,
    globalChangeRatio,
    roiChangeRatio,
    reason: verifiedChanged
      ? `Screen content changed (${(globalChangeRatio * 100).toFixed(3)}% outside status/nav bars).`
      : `Screen change (${(globalChangeRatio * 100).toFixed(4)}%) below threshold (${(fullThreshold * 100).toFixed(4)}%).`,
  };
}

/**
 * Waits until consecutive screenshots settle within `stabilityThreshold`.
 */
export async function waitForScreenStability(
  captureScreenshotBase64: () => Promise<string>,
  options?: {
    maxTimeoutMs?: number;
    intervalMs?: number;
    stabilityThreshold?: number;
  },
): Promise<{ screenshotBase64: string; settled: boolean; attempts: number }> {
  const maxTimeoutMs = options?.maxTimeoutMs ?? 1500;
  const intervalMs = options?.intervalMs ?? 200;
  const stabilityThreshold = options?.stabilityThreshold ?? 0.001;

  let prev = await captureScreenshotBase64();
  const startedAt = Date.now();
  let attempts = 0;

  while (Date.now() - startedAt < maxTimeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    attempts += 1;
    const curr = await captureScreenshotBase64();
    const diff = checkUiChange({
      beforeBase64: prev,
      afterBase64: curr,
      action: "settle",
      fullScreenThreshold: stabilityThreshold,
    });
    prev = curr;
    if (!diff.verifiedChanged) {
      return { screenshotBase64: curr, settled: true, attempts };
    }
  }

  return { screenshotBase64: prev, settled: false, attempts };
}
