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
 * - artemis/drivers/android/hierarchy.py
 * - artemis/clients/accessibility_client.py (normalize_helper_elements)
 */

import { toNormalizedPoint } from "./coordinates";
import type { AndroidScreenDimensions, AndroidUiElement } from "./types";

const BOUNDS_REGEX = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) =>
      String.fromCodePoint(parseInt(hex, 16) || 32),
    );
}

function parseXmlAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrPattern.exec(attrString)) !== null) {
    const key = m[1]!;
    const val = m[2] !== undefined ? m[2] : (m[3] ?? "");
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

export function parseBoundsString(
  boundsStr: string | undefined | null,
): [number, number, number, number] | null {
  if (!boundsStr || typeof boundsStr !== "string") return null;
  const match = BOUNDS_REGEX.exec(boundsStr);
  if (!match) return null;
  const x1 = Number.parseInt(match[1]!, 10);
  const y1 = Number.parseInt(match[2]!, 10);
  const x2 = Number.parseInt(match[3]!, 10);
  const y2 = Number.parseInt(match[4]!, 10);
  if (x1 >= x2 || y1 >= y2) return null;
  return [x1, y1, x2, y2];
}

function buildNormalizedBounds(
  bounds: [number, number, number, number],
  screen: AndroidScreenDimensions,
): {
  center: [number, number];
  normalizedBounds: [number, number, number, number];
  normalizedCenter: [number, number];
} {
  const [x1, y1, x2, y2] = bounds;
  const cx = Math.floor((x1 + x2) / 2);
  const cy = Math.floor((y1 + y2) / 2);
  const [nx1, ny1] = toNormalizedPoint(x1, y1, screen);
  const [nx2, ny2] = toNormalizedPoint(x2, y2, screen);
  const [ncx, ncy] = toNormalizedPoint(cx, cy, screen);
  return {
    center: [cx, cy],
    normalizedBounds: [nx1, ny1, nx2, ny2],
    normalizedCenter: [ncx, ncy],
  };
}

/**
 * Parses UIAutomator / Artemis Helper XML hierarchy dump into structured indexed nodes.
 * Mirrors upstream `parse_ui_hierarchy` while adding focusable/scrollable/editable flags
 * and normalized coordinates.
 */
export function parseUiHierarchyXml(
  xmlString: string,
  screen: AndroidScreenDimensions = { width: 1080, height: 2400 },
): AndroidUiElement[] {
  if (!xmlString || typeof xmlString !== "string") return [];
  const elements: AndroidUiElement[] = [];
  const tagRegex = /<node\b([^>]*?)\/?>/gi;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(xmlString)) !== null) {
    const attribs = parseXmlAttributes(match[1] ?? "");
    const bounds = parseBoundsString(attribs.bounds);
    if (!bounds) continue;

    const text = (attribs.text || "").trim();
    const contentDesc = (attribs["content-desc"] || "").trim();
    const effectiveText = text || contentDesc;
    const resourceId = (attribs["resource-id"] || "").trim();
    const className = (attribs.class || "").trim();
    const clickable = attribs.clickable === "true";
    const focusable = attribs.focusable === "true";
    const focused = attribs.focused === "true";
    const scrollable = attribs.scrollable === "true";
    const enabled = attribs.enabled !== "false";
    const visible = attribs["visible-to-user"] !== "false";
    const editable =
      className.includes("EditText") ||
      attribs.editable === "true" ||
      (focusable && !clickable && className.toLowerCase().includes("input"));

    if (
      !effectiveText &&
      !clickable &&
      !resourceId &&
      !scrollable &&
      !editable
    ) {
      continue;
    }

    const geo = buildNormalizedBounds(bounds, screen);
    elements.push({
      index: elements.length,
      text: effectiveText,
      contentDesc,
      resourceId,
      className,
      clickable,
      focusable,
      focused,
      scrollable,
      editable,
      enabled,
      visible,
      bounds,
      center: geo.center,
      normalizedBounds: geo.normalizedBounds,
      normalizedCenter: geo.normalizedCenter,
    });
  }

  return elements;
}

export interface RawHelperElement {
  text?: string;
  contentDesc?: string;
  "content-desc"?: string;
  resourceId?: string;
  "resource-id"?: string;
  class?: string;
  className?: string;
  clickable?: boolean | string;
  focusable?: boolean | string;
  focused?: boolean | string;
  scrollable?: boolean | string;
  editable?: boolean | string;
  enabled?: boolean | string;
  visible?: boolean | string;
  visibleToUser?: boolean | string;
  is_ocr?: boolean;
  bounds?:
    | string
    | [number, number, number, number]
    | { left?: number; top?: number; right?: number; bottom?: number };
  children?: RawHelperElement[];
}

/**
 * Flattens and normalizes helper `/dump` JSON elements into Eren's indexed UI contract.
 * Mirrors upstream `normalize_helper_elements` and preserves `bounds` normalization.
 */
export function normalizeHelperElements(
  rawElements: RawHelperElement[] | undefined | null,
  screen: AndroidScreenDimensions = { width: 1080, height: 2400 },
): AndroidUiElement[] {
  if (!Array.isArray(rawElements)) return [];
  const results: AndroidUiElement[] = [];

  const visit = (item: RawHelperElement) => {
    if (!item || typeof item !== "object") return;
    let rect: [number, number, number, number] | null = null;
    if (typeof item.bounds === "string") {
      rect = parseBoundsString(item.bounds);
    } else if (Array.isArray(item.bounds) && item.bounds.length === 4) {
      const [x1, y1, x2, y2] = item.bounds.map((v) => Math.trunc(Number(v) || 0));
      if (x1 < x2 && y1 < y2) rect = [x1, y1, x2, y2];
    } else if (item.bounds && typeof item.bounds === "object") {
      const b = item.bounds as { left?: number; top?: number; right?: number; bottom?: number };
      const x1 = Math.trunc(Number(b.left ?? 0));
      const y1 = Math.trunc(Number(b.top ?? 0));
      const x2 = Math.trunc(Number(b.right ?? 0));
      const y2 = Math.trunc(Number(b.bottom ?? 0));
      if (x1 < x2 && y1 < y2) rect = [x1, y1, x2, y2];
    }

    if (rect) {
      const text = String(item.text || "").trim();
      const contentDesc = String(item.contentDesc || item["content-desc"] || "").trim();
      const effectiveText = text || contentDesc;
      const resourceId = String(item.resourceId || item["resource-id"] || "").trim();
      const className = String(item.className || item.class || "").trim();
      const clickable = item.clickable === true || item.clickable === "true";
      const focusable = item.focusable === true || item.focusable === "true";
      const focused = item.focused === true || item.focused === "true";
      const scrollable = item.scrollable === true || item.scrollable === "true";
      const enabled = item.enabled !== false && item.enabled !== "false";
      const visible =
        item.visible !== false &&
        item.visible !== "false" &&
        item.visibleToUser !== false &&
        item.visibleToUser !== "false";
      const editable =
        item.editable === true ||
        item.editable === "true" ||
        className.includes("EditText");

      if (visible && (effectiveText || clickable || resourceId || scrollable || editable)) {
        const geo = buildNormalizedBounds(rect, screen);
        results.push({
          index: results.length,
          text: effectiveText,
          contentDesc,
          resourceId,
          className,
          clickable,
          focusable,
          focused,
          scrollable,
          editable,
          enabled,
          visible,
          ...(item.is_ocr ? { isOcr: true } : {}),
          bounds: rect,
          center: geo.center,
          normalizedBounds: geo.normalizedBounds,
          normalizedCenter: geo.normalizedCenter,
        });
      }
    }

    if (Array.isArray(item.children)) {
      for (const child of item.children) {
        visit(child);
      }
    }
  };

  for (const el of rawElements) {
    visit(el);
  }
  return results;
}

export function normalizeAndroidHierarchy(input: {
  xml?: string | null;
  elements?: RawHelperElement[] | null;
  screen: AndroidScreenDimensions;
}): AndroidUiElement[] {
  if (Array.isArray(input.elements) && input.elements.length > 0) {
    const fromJson = normalizeHelperElements(input.elements, input.screen);
    if (fromJson.length > 0) return fromJson;
  }
  if (input.xml) {
    return parseUiHierarchyXml(input.xml, input.screen);
  }
  return [];
}

/**
 * Formats indexed interactive UI elements concisely for model context after sanitization.
 */
export function formatIndexedUiElements(elements: AndroidUiElement[], maxItems = 80): string {
  return elements
    .slice(0, maxItems)
    .map((el) => {
      const flags = [
        el.clickable ? "clickable" : "",
        el.editable ? "editable" : "",
        el.scrollable ? "scrollable" : "",
        el.focused ? "focused" : "",
        el.isOcr ? "ocr" : "",
      ]
        .filter(Boolean)
        .join(",");
      const label = el.text ? `"${el.text.replace(/\s+/g, " ").slice(0, 80)}"` : '""';
      const rid = el.resourceId ? ` id=${el.resourceId}` : "";
      const cls = el.className ? ` ${el.className.split(".").pop()}` : "";
      return `[${el.index}]${cls} ${label}${rid} center=[${el.normalizedCenter[0]},${el.normalizedCenter[1]}] (${flags || "node"})`;
    })
    .join("\n");
}
