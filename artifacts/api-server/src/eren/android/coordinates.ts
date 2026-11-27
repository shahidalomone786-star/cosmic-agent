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
 * - artemis/utils/coordinates.py
 * - artemis/mcp/actuators/adb.py
 */

import type { AndroidScreenDimensions } from "./types";

export const DEFAULT_SCREEN_DIMENSIONS: AndroidScreenDimensions = {
  width: 1080,
  height: 2400,
};

export function normalizeDimensions(
  dims?: Partial<AndroidScreenDimensions> | null,
): AndroidScreenDimensions {
  const width =
    typeof dims?.width === "number" && Number.isFinite(dims.width) && dims.width > 0
      ? Math.trunc(dims.width)
      : DEFAULT_SCREEN_DIMENSIONS.width;
  const height =
    typeof dims?.height === "number" && Number.isFinite(dims.height) && dims.height > 0
      ? Math.trunc(dims.height)
      : DEFAULT_SCREEN_DIMENSIONS.height;
  return {
    width,
    height,
    ...(typeof dims?.densityDpi === "number" ? { densityDpi: dims.densityDpi } : {}),
  };
}

export function clampPixelCoordinate(value: number, maxExclusive: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Math.max(1, maxExclusive) - 1, Math.round(value)));
}

export function clampNormalizedCoordinate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1000, Math.round(value)));
}

/**
 * Converts normalized [0..1000] point into clamped physical screen pixels.
 */
export function toPixelPoint(
  nx: number,
  ny: number,
  screen?: Partial<AndroidScreenDimensions> | null,
): [number, number] {
  const { width, height } = normalizeDimensions(screen);
  const clampedNx = clampNormalizedCoordinate(nx);
  const clampedNy = clampNormalizedCoordinate(ny);
  const px = clampPixelCoordinate((clampedNx * width) / 1000, width);
  const py = clampPixelCoordinate((clampedNy * height) / 1000, height);
  return [px, py];
}

/**
 * Converts physical pixel point into clamped normalized [0..1000] coordinates.
 */
export function toNormalizedPoint(
  x: number,
  y: number,
  screen?: Partial<AndroidScreenDimensions> | null,
): [number, number] {
  const { width, height } = normalizeDimensions(screen);
  const nx = clampNormalizedCoordinate((x * 1000) / width);
  const ny = clampNormalizedCoordinate((y * 1000) / height);
  return [nx, ny];
}

/**
 * Resolves a directional swipe/scroll ("up" | "down" | "left" | "right") into
 * normalized start/end coordinates matching upstream google/artemis defaults.
 */
export function resolveSwipeDirectionNormalized(
  direction: "up" | "down" | "left" | "right",
): { start: [number, number]; end: [number, number] } {
  switch (direction) {
    case "up":
      return { start: [500, 720], end: [500, 280] };
    case "down":
      return { start: [500, 280], end: [500, 720] };
    case "left":
      return { start: [760, 500], end: [240, 500] };
    case "right":
      return { start: [240, 500], end: [760, 500] };
  }
}

export function normalizeSwipeVector(input: {
  direction?: "up" | "down" | "left" | "right";
  startPixels?: [number, number];
  endPixels?: [number, number];
  startNormalized?: [number, number];
  endNormalized?: [number, number];
  screen?: Partial<AndroidScreenDimensions> | null;
}): {
  startPixels: [number, number];
  endPixels: [number, number];
  startNormalized: [number, number];
  endNormalized: [number, number];
} {
  const dims = normalizeDimensions(input.screen);

  if (input.startNormalized && input.endNormalized) {
    const sn: [number, number] = [
      clampNormalizedCoordinate(input.startNormalized[0]),
      clampNormalizedCoordinate(input.startNormalized[1]),
    ];
    const en: [number, number] = [
      clampNormalizedCoordinate(input.endNormalized[0]),
      clampNormalizedCoordinate(input.endNormalized[1]),
    ];
    return {
      startNormalized: sn,
      endNormalized: en,
      startPixels: toPixelPoint(sn[0], sn[1], dims),
      endPixels: toPixelPoint(en[0], en[1], dims),
    };
  }

  if (input.startPixels && input.endPixels) {
    const sp: [number, number] = [
      clampPixelCoordinate(input.startPixels[0], dims.width),
      clampPixelCoordinate(input.startPixels[1], dims.height),
    ];
    const ep: [number, number] = [
      clampPixelCoordinate(input.endPixels[0], dims.width),
      clampPixelCoordinate(input.endPixels[1], dims.height),
    ];
    return {
      startPixels: sp,
      endPixels: ep,
      startNormalized: toNormalizedPoint(sp[0], sp[1], dims),
      endNormalized: toNormalizedPoint(ep[0], ep[1], dims),
    };
  }

  const dir = resolveSwipeDirectionNormalized(input.direction ?? "up");
  return {
    startNormalized: dir.start,
    endNormalized: dir.end,
    startPixels: toPixelPoint(dir.start[0], dir.start[1], dims),
    endPixels: toPixelPoint(dir.end[0], dir.end[1], dims),
  };
}
