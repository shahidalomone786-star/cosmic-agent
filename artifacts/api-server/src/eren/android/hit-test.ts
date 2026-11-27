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
 * - artemis/utils/element_hit_test.py
 * - artemis/mcp/actuators/adb.py (find_element_at_coords)
 */

import { toNormalizedPoint, toPixelPoint } from "./coordinates";
import type { AndroidScreenDimensions, AndroidUiElement } from "./types";

export interface HitTestResult {
  element: AndroidUiElement | null;
  source: "hit_test" | "ocr" | "none";
}

/**
 * Finds the smallest-area visible UI element containing pixel [x, y].
 * Accessibility/XML nodes strictly take priority over OCR boxes, mirroring upstream
 * `element_hit_test.find_element_at_point`.
 */
export function findElementAtPoint(
  elements: AndroidUiElement[],
  x: number,
  y: number,
  options?: { focusableOnly?: boolean },
): HitTestResult {
  let bestXml: { area: number; element: AndroidUiElement } | null = null;
  let bestOcr: { area: number; element: AndroidUiElement } | null = null;

  for (const el of elements) {
    if (!el.visible) continue;
    if (options?.focusableOnly && !(el.focusable || el.clickable || el.editable)) {
      continue;
    }
    const [left, top, right, bottom] = el.bounds;
    if (x < left || x > right || y < top || y > bottom) {
      continue;
    }
    const area = Math.max(1, right - left) * Math.max(1, bottom - top);
    if (el.isOcr) {
      if (!bestOcr || area < bestOcr.area) {
        bestOcr = { area, element: el };
      }
    } else {
      if (!bestXml || area < bestXml.area) {
        bestXml = { area, element: el };
      }
    }
  }

  if (bestXml) return { element: bestXml.element, source: "hit_test" };
  if (bestOcr) return { element: bestOcr.element, source: "ocr" };
  return { element: null, source: "none" };
}

export function resolveTargetPoint(input: {
  elementIndex?: number;
  coordinates?: [number, number];
  normalizedCoordinates?: [number, number];
  elements: AndroidUiElement[];
  screen: AndroidScreenDimensions;
}): {
  ok: boolean;
  pixelPoint?: [number, number];
  normalizedPoint?: [number, number];
  matchedElement?: AndroidUiElement;
  error?: string;
} {
  if (typeof input.elementIndex === "number") {
    const matched = input.elements.find((el) => el.index === input.elementIndex);
    if (!matched) {
      return {
        ok: false,
        error: `Element index [${input.elementIndex}] was not found in the current observation (${input.elements.length} elements available).`,
      };
    }
    return {
      ok: true,
      pixelPoint: [...matched.center] as [number, number],
      normalizedPoint: [...matched.normalizedCenter] as [number, number],
      matchedElement: matched,
    };
  }

  if (input.normalizedCoordinates) {
    const [nx, ny] = input.normalizedCoordinates;
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
      return { ok: false, error: "Invalid normalizedCoordinates." };
    }
    const px = toPixelPoint(nx, ny, input.screen);
    const norm = toNormalizedPoint(px[0], px[1], input.screen);
    const hit = findElementAtPoint(input.elements, px[0], px[1]);
    return {
      ok: true,
      pixelPoint: px,
      normalizedPoint: norm,
      ...(hit.element ? { matchedElement: hit.element } : {}),
    };
  }

  if (input.coordinates) {
    const [x, y] = input.coordinates;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      return { ok: false, error: "Invalid pixel coordinates." };
    }
    if (x >= input.screen.width || y >= input.screen.height) {
      return {
        ok: false,
        error: `Pixel coordinates [${x}, ${y}] exceed screen bounds ${input.screen.width}x${input.screen.height}.`,
      };
    }
    const px: [number, number] = [Math.round(x), Math.round(y)];
    const norm = toNormalizedPoint(px[0], px[1], input.screen);
    const hit = findElementAtPoint(input.elements, px[0], px[1]);
    return {
      ok: true,
      pixelPoint: px,
      normalizedPoint: norm,
      ...(hit.element ? { matchedElement: hit.element } : {}),
    };
  }

  return {
    ok: false,
    error: "Target missing: provide elementIndex, normalizedCoordinates, or pixel coordinates.",
  };
}
