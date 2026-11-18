#!/usr/bin/env node
/**
 * Idempotent Icon Asset Pipeline (scripts/icons/build.mjs)
 *
 * - Reads Lottie JSON animations from public/assets/aistudio/ (and optional assets-inbox/ packs)
 * - Ignores non-icon leftover files cleanly (configs, photos, unrelated manifests)
 * - Deduplicates identical asset payloads (e.g. *__1__* suffixes)
 * - Sanitizes Lottie JSONs: strips all JS expression fields ("x" strings), enforces <= 60 KB/asset
 * - Sanitizes SVG assets: strips <script>, <foreignObject>, on* handlers, external hrefs,
 *   javascript: URIs, and embedded raster images; normalizes monochrome line icons to
 *   viewBox="0 0 24 24" with currentColor and stroke-width token
 * - Extracts crisp normalized static SVG snapshots (viewBox="0 0 24 24") for each Lottie icon
 * - Writes deterministic outputs to artifacts/cosmic-agent/src/icons/:
 *     - packs/lottie-mit/<id>.json
 *     - packs/lottie-mit/<id>.svg
 *     - packs/lottie-mit/static-svgs.ts
 *     - icons.manifest.json
 *     - THIRD_PARTY_ICONS.md
 *     - licenses/USER_VERIFIED_MIT.txt
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

const SOURCE_AISTUDIO_DIR = path.join(ROOT_DIR, 'public', 'assets', 'aistudio');
const SOURCE_INBOX_DIR = path.join(ROOT_DIR, 'assets-inbox');
const OUTPUT_ICONS_DIR = path.join(ROOT_DIR, 'artifacts', 'cosmic-agent', 'src', 'icons');
const PACK_ID = 'lottie-mit';
const PACK_DIR = path.join(OUTPUT_ICONS_DIR, 'packs', PACK_ID);
const LICENSES_DIR = path.join(OUTPUT_ICONS_DIR, 'licenses');
const MANIFEST_PATH = path.join(OUTPUT_ICONS_DIR, 'icons.manifest.json');
const THIRD_PARTY_MD_PATH = path.join(OUTPUT_ICONS_DIR, 'THIRD_PARTY_ICONS.md');
const STATIC_SVGS_TS_PATH = path.join(PACK_DIR, 'static-svgs.ts');

const MAX_ASSET_BYTES = 60 * 1024; // 60 KB per asset
const MAX_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MB total cap
const LOOP_DEFAULT_IDS = new Set([
  'activity',
  'airplay',
  'infinity',
  'loading',
  'loading-v2',
  'loading-v3',
  'loading-v4',
  'refresh',
]);

// ---------- Security & Sanitization ----------

/**
 * Strips After Effects / Bodymovin JS expressions (`"x": "..."`) recursively.
 * Keeps numeric `"x"` properties (like `{ "x": [0.3] }` cubic bezier tangents or mask expansion).
 */
export function stripLottieExpressions(node, pathAcc = '') {
  const stripped = [];
  if (Array.isArray(node)) {
    const out = node.map((item, idx) => {
      const res = stripLottieExpressions(item, `${pathAcc}[${idx}]`);
      stripped.push(...res.stripped);
      return res.value;
    });
    return { value: out, stripped };
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(node)) {
      if (key === 'x' && typeof val === 'string') {
        stripped.push(`${pathAcc}.x`);
        continue;
      }
      const res = stripLottieExpressions(val, `${pathAcc}.${key}`);
      stripped.push(...res.stripped);
      out[key] = res.value;
    }
    return { value: out, stripped };
  }
  return { value: node, stripped };
}

/**
 * Sanitizes an SVG string:
 * - Removes <script>, <foreignObject>, <iframe >, <object>, <embed>, <image>
 * - Removes all on* event attributes
 * - Removes javascript:/data:image URIs and external http(s)/protocol-relative href/xlink:href
 * - Normalizes monochrome line icons to currentColor & stroke-width token if colorMode === 'monochrome'
 */
export function sanitizeSvgString(rawSvg, { normalizeColorMode = 'monochrome', targetViewBox = '0 0 24 24' } = {}) {
  let svg = String(rawSvg)
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    // Dangerous elements
    .replace(/<\s*(script|foreignObject|iframe|object|embed|image)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|foreignObject|iframe|object|embed|image)\b[^>]*\/?>/gi, '')
    // on* event handler attributes
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // javascript: / vbscript: / data:image URIs in href/xlink:href/src
    .replace(/\s+(?:xlink:)?(?:href|src)\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:image\/|https?:\/\/|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|data:image\/|https?:\/\/|\/\/)[^']*')/gi, '');

  if (normalizeColorMode === 'monochrome') {
    svg = svg
      .replace(/stroke\s*=\s*"(?:#000000|#000|#231f20|black)"/gi, 'stroke="currentColor"')
      .replace(/fill\s*=\s*"(?:#000000|#000|#231f20|black)"/gi, 'fill="currentColor"')
      .replace(/stroke-width\s*=\s*"[0-9.]+"/gi, 'stroke-width="1.5"');
  }

  if (targetViewBox && /<svg\b/i.test(svg)) {
    if (/viewBox\s*=/i.test(svg)) {
      svg = svg.replace(/viewBox\s*=\s*"[^"]*"/i, `viewBox="${targetViewBox}"`);
    } else {
      svg = svg.replace(/<svg\b/i, `<svg viewBox="${targetViewBox}"`);
    }
  }

  return svg.replace(/>\s+</g, '><').trim();
}

// ---------- Lottie Math & Static SVG Frame Extractor ----------

function solveCubicBezier(x1, y1, x2, y2, u) {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  let t = u;
  for (let i = 0; i < 8; i++) {
    const mt = 1 - t;
    const x = 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t - u;
    const dx = 3 * mt * mt * x1 + 6 * mt * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (Math.abs(dx) < 1e-6) break;
    t = Math.min(1, Math.max(0, t - x / dx));
  }
  const mt = 1 - t;
  return 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t;
}

function evalScalarOrArray(prop, frame, fallback) {
  if (!prop) return fallback;
  if (prop.a === 0 || !Array.isArray(prop.k) || typeof prop.k[0] === 'number') {
    return prop.k !== undefined ? prop.k : fallback;
  }
  const kfs = prop.k;
  if (!kfs.length) return fallback;
  if (frame <= kfs[0].t) return kfs[0].s ?? fallback;
  for (let i = 0; i < kfs.length - 1; i++) {
    const cur = kfs[i];
    const next = kfs[i + 1];
    if (frame >= cur.t && frame <= next.t) {
      if (cur.h === 1) return cur.s;
      const span = next.t - cur.t;
      const u = span > 0 ? (frame - cur.t) / span : 1;
      const sVal = cur.s;
      const eVal = cur.e ?? next.s;
      if (Array.isArray(sVal) && Array.isArray(eVal)) {
        const ix = cur.i?.x;
        const iy = cur.i?.y;
        const ox = cur.o?.x;
        const oy = cur.o?.y;
        return sVal.map((sv, idx) => {
          const ev = eVal[idx] ?? sv;
          const x1 = Array.isArray(ox) ? (ox[idx] ?? ox[0] ?? 0) : (ox ?? 0);
          const y1 = Array.isArray(oy) ? (oy[idx] ?? oy[0] ?? 0) : (oy ?? 0);
          const x2 = Array.isArray(ix) ? (ix[idx] ?? ix[0] ?? 1) : (ix ?? 1);
          const y2 = Array.isArray(iy) ? (iy[idx] ?? iy[0] ?? 1) : (iy ?? 1);
          const p = solveCubicBezier(x1, y1, x2, y2, u);
          return sv + (ev - sv) * p;
        });
      }
      if (typeof sVal === 'number' && typeof eVal === 'number') {
        const p = solveCubicBezier(cur.o?.x ?? 0, cur.o?.y ?? 0, cur.i?.x ?? 1, cur.i?.y ?? 1, u);
        return sVal + (eVal - sVal) * p;
      }
      return sVal;
    }
  }
  const last = kfs[kfs.length - 1];
  return last.s ?? last.e ?? fallback;
}

function evalNum(prop, frame, fallback = 0) {
  const v = evalScalarOrArray(prop, frame, fallback);
  return Array.isArray(v) ? Number(v[0] ?? fallback) : Number(v ?? fallback);
}

function evalVec(prop, frame, fallback = [0, 0]) {
  const v = evalScalarOrArray(prop, frame, fallback);
  if (Array.isArray(v)) return [Number(v[0] ?? fallback[0]), Number(v[1] ?? fallback[1])];
  return fallback;
}

function evalShapeData(prop, frame) {
  if (!prop) return null;
  if (prop.a === 0 || (prop.k && !Array.isArray(prop.k))) return prop.k;
  const kfs = prop.k;
  if (!Array.isArray(kfs) || !kfs.length) return null;
  if (frame <= kfs[0].t) return kfs[0].s?.[0] ?? kfs[0].s;
  for (let i = 0; i < kfs.length - 1; i++) {
    const cur = kfs[i];
    const next = kfs[i + 1];
    if (frame >= cur.t && frame <= next.t) {
      const s = Array.isArray(cur.s) ? cur.s[0] : cur.s;
      const e = Array.isArray(cur.e) ? cur.e[0] : (cur.e ?? (Array.isArray(next.s) ? next.s[0] : next.s));
      if (cur.h === 1 || !e || !s?.v || !e?.v || s.v.length !== e.v.length) return s;
      const u = next.t > cur.t ? (frame - cur.t) / (next.t - cur.t) : 1;
      const x1 = Array.isArray(cur.o?.x) ? cur.o.x[0] : (cur.o?.x ?? 0);
      const y1 = Array.isArray(cur.o?.y) ? cur.o.y[0] : (cur.o?.y ?? 0);
      const x2 = Array.isArray(cur.i?.x) ? cur.i.x[0] : (cur.i?.x ?? 1);
      const y2 = Array.isArray(cur.i?.y) ? cur.i.y[0] : (cur.i?.y ?? 1);
      const p = solveCubicBezier(x1, y1, x2, y2, u);
      const lerp2 = (a, b) => [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];
      return {
        c: s.c,
        v: s.v.map((pt, idx) => lerp2(pt, e.v[idx])),
        i: s.i.map((pt, idx) => lerp2(pt, e.i[idx])),
        o: s.o.map((pt, idx) => lerp2(pt, e.o[idx])),
      };
    }
  }
  const last = kfs[kfs.length - 1];
  return (Array.isArray(last.s) ? last.s[0] : last.s) ?? (Array.isArray(last.e) ? last.e[0] : last.e);
}

function shapeToSvgD(shape, coordScale = 1) {
  if (!shape || !Array.isArray(shape.v) || shape.v.length === 0) return '';
  const { v, i = [], o = [], c } = shape;
  const sc = coordScale;
  const parts = [`M${fmt(v[0][0] * sc)},${fmt(v[0][1] * sc)}`];
  for (let idx = 1; idx < v.length; idx++) {
    const p0 = v[idx - 1];
    const p1 = v[idx];
    const o0 = o[idx - 1] ?? [0, 0];
    const i1 = i[idx] ?? [0, 0];
    const cx1 = (p0[0] + o0[0]) * sc;
    const cy1 = (p0[1] + o0[1]) * sc;
    const cx2 = (p1[0] + i1[0]) * sc;
    const cy2 = (p1[1] + i1[1]) * sc;
    if (Math.abs(o0[0]) < 1e-4 && Math.abs(o0[1]) < 1e-4 && Math.abs(i1[0]) < 1e-4 && Math.abs(i1[1]) < 1e-4) {
      parts.push(`L${fmt(p1[0] * sc)},${fmt(p1[1] * sc)}`);
    } else {
      parts.push(`C${fmt(cx1)},${fmt(cy1)} ${fmt(cx2)},${fmt(cy2)} ${fmt(p1[0] * sc)},${fmt(p1[1] * sc)}`);
    }
  }
  if (c && v.length > 1) {
    const p0 = v[v.length - 1];
    const p1 = v[0];
    const o0 = o[v.length - 1] ?? [0, 0];
    const i1 = i[0] ?? [0, 0];
    if (Math.abs(o0[0]) < 1e-4 && Math.abs(o0[1]) < 1e-4 && Math.abs(i1[0]) < 1e-4 && Math.abs(i1[1]) < 1e-4) {
      parts.push('Z');
    } else {
      parts.push(`C${fmt((p0[0] + o0[0]) * sc)},${fmt((p0[1] + o0[1]) * sc)} ${fmt((p1[0] + i1[0]) * sc)},${fmt((p1[1] + i1[1]) * sc)} ${fmt(p1[0] * sc)},${fmt(p1[1] * sc)}Z`);
    }
  }
  return parts.join('');
}

function fmt(n) {
  return Number(n.toFixed(3)).toString();
}

function rgbToHexOrCurrent(rgbArr, allowMulticolor) {
  if (!Array.isArray(rgbArr)) return 'currentColor';
  const r = Math.round((rgbArr[0] ?? 0) * 255);
  const g = Math.round((rgbArr[1] ?? 0) * 255);
  const b = Math.round((rgbArr[2] ?? 0) * 255);
  // Dark monochrome inks map directly to currentColor
  if (r <= 45 && g <= 45 && b <= 45) return 'currentColor';
  if (!allowMulticolor && r >= 245 && g >= 245 && b >= 245) return '#ffffff';
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

function buildTransformAttr(tr, frame, coordScale = 1) {
  if (!tr) return '';
  const p = evalVec(tr.p, frame, [0, 0]);
  const a = evalVec(tr.a, frame, [0, 0]);
  const s = evalVec(tr.s, frame, [100, 100]);
  const r = evalNum(tr.r, frame, 0);
  const ops = [];
  if (Math.abs(p[0]) > 1e-4 || Math.abs(p[1]) > 1e-4) ops.push(`translate(${fmt(p[0] * coordScale)},${fmt(p[1] * coordScale)})`);
  if (Math.abs(r) > 1e-4) ops.push(`rotate(${fmt(r)})`);
  if (Math.abs(s[0] - 100) > 1e-4 || Math.abs(s[1] - 100) > 1e-4) ops.push(`scale(${fmt(s[0] / 100)},${fmt(s[1] / 100)})`);
  if (Math.abs(a[0]) > 1e-4 || Math.abs(a[1]) > 1e-4) ops.push(`translate(${fmt(-a[0] * coordScale)},${fmt(-a[1] * coordScale)})`);
  return ops.join(' ');
}

function resolveLayerTransformChain(layer, layersByInd, frame, coordScale = 1) {
  const chain = [];
  let cur = layer;
  const visited = new Set();
  while (cur && !visited.has(cur.ind)) {
    visited.add(cur.ind);
    const tf = buildTransformAttr(cur.ks, frame, coordScale);
    if (tf) chain.unshift(tf);
    cur = cur.parent != null ? layersByInd.get(cur.parent) : null;
  }
  return chain.join(' ');
}

function renderGroupToSvg(items, frame, allowMulticolor, trimOverride = null, coordScale = 1) {
  const paths = [];
  let stroke = null;
  let fill = null;
  let tr = null;
  let localTrim = trimOverride;

  for (const item of items) {
    if (item.ty === 'tr') tr = item;
    else if (item.ty === 'st') stroke = item;
    else if (item.ty === 'fl') fill = item;
    else if (item.ty === 'tm') {
      const s = evalNum(item.s, frame, 0);
      const e = evalNum(item.e, frame, 100);
      const o = evalNum(item.o, frame, 0);
      localTrim = { s, e, o };
    }
  }

  // Evaluate nested groups and paths
  const innerElements = [];
  for (const item of items) {
    if (item.ty === 'sh') {
      const sh = evalShapeData(item.ks, frame);
      const d = shapeToSvgD(sh, coordScale);
      if (d) paths.push(d);
    } else if (item.ty === 'gr' && Array.isArray(item.it)) {
      const sub = renderGroupToSvg(item.it, frame, allowMulticolor, localTrim, coordScale);
      if (sub.markup) innerElements.push(sub.markup);
    }
  }

  let visibleScore = 0;
  const drawMarkup = [];

  for (const d of paths) {
    const attrs = [`d="${d}"`];
    let hasVisiblePaint = false;

    if (fill) {
      const fo = evalNum(fill.o, frame, 100) / 100;
      if (fo > 0.01) {
        const fc = rgbToHexOrCurrent(evalVec(fill.c, frame, [0, 0, 0]).length ? evalScalarOrArray(fill.c, frame, [0, 0, 0]) : [0, 0, 0], allowMulticolor);
        attrs.push(`fill="${fc}"`);
        if (fo < 0.999) attrs.push(`fill-opacity="${fmt(fo)}"`);
        if (fill.r === 2) attrs.push('fill-rule="evenodd"');
        hasVisiblePaint = true;
      } else {
        attrs.push('fill="none"');
      }
    } else {
      attrs.push('fill="none"');
    }

    if (stroke) {
      const so = evalNum(stroke.o, frame, 100) / 100;
      const sw = evalNum(stroke.w, frame, 2) * coordScale;
      let trimSpan = 100;
      if (localTrim) {
        const start = Math.min(localTrim.s, localTrim.e);
        const end = Math.max(localTrim.s, localTrim.e);
        trimSpan = Math.max(0, Math.min(100, end - start));
        if (trimSpan <= 0.05) {
          continue; // Nothing drawn at this frame
        }
        if (trimSpan < 99.95) {
          const offsetNorm = ((start + localTrim.o / 3.6) % 100 + 100) % 100;
          attrs.push('pathLength="100"');
          attrs.push(`stroke-dasharray="${fmt(trimSpan)} ${fmt(100 - trimSpan + 0.01)}"`);
          if (Math.abs(offsetNorm) > 0.01) {
            attrs.push(`stroke-dashoffset="${fmt(-offsetNorm)}"`);
          }
        }
      }
      if (so > 0.01 && sw > 0) {
        const sc = rgbToHexOrCurrent(evalScalarOrArray(stroke.c, frame, [0, 0, 0]), allowMulticolor);
        attrs.push(`stroke="${sc}"`);
        attrs.push(`stroke-width="${fmt(sw)}"`);
        attrs.push(`stroke-linecap="${stroke.lc === 1 ? 'butt' : stroke.lc === 3 ? 'square' : 'round'}"`);
        attrs.push(`stroke-linejoin="${stroke.lj === 1 ? 'miter' : stroke.lj === 3 ? 'bevel' : 'round'}"`);
        if (so < 0.999) attrs.push(`stroke-opacity="${fmt(so)}"`);
        hasVisiblePaint = true;
        visibleScore += trimSpan / 100;
      }
    } else if (hasVisiblePaint) {
      visibleScore += 1;
    }

    if (hasVisiblePaint) {
      drawMarkup.push(`<path ${attrs.join(' ')}/>`);
    }
  }

  const allChildren = [...innerElements, ...drawMarkup].join('');
  if (!allChildren) return { markup: '', visibleScore: 0 };

  const groupAttrs = [];
  const tf = buildTransformAttr(tr, frame, coordScale);
  if (tf) groupAttrs.push(`transform="${tf}"`);
  const go = tr ? evalNum(tr.o, frame, 100) / 100 : 1;
  if (go < 0.01) return { markup: '', visibleScore: 0 };
  if (go < 0.999) groupAttrs.push(`opacity="${fmt(go)}"`);

  const markup = groupAttrs.length ? `<g ${groupAttrs.join(' ')}>${allChildren}</g>` : allChildren;
  return { markup, visibleScore: visibleScore + innerElements.length * 0.5 };
}

function renderLottieFrameToSvg(lottie, frame, idPrefix, allowMulticolor) {
  const layersByInd = new Map();
  for (const l of lottie.layers ?? []) {
    if (l.ind != null) layersByInd.set(l.ind, l);
  }
  const defs = [];
  const layerMarkups = [];
  let totalScore = 0;
  const scale = 24 / (lottie.w || 32);

  // Lottie renders layers bottom-to-top in reverse array order
  const orderedLayers = [...(lottie.layers ?? [])].reverse();
  let maskIdx = 0;

  for (const layer of orderedLayers) {
    if (layer.ty !== 4) continue;
    const ip = layer.ip ?? 0;
    const op = layer.op ?? lottie.op ?? 60;
    if (frame < ip || frame > op) continue;

    const layerOpacity = evalNum(layer.ks?.o, frame, 100) / 100;
    if (layerOpacity < 0.01) continue;

    const layerContentParts = [];
    for (const shape of layer.shapes ?? []) {
      if (shape.ty === 'gr' && Array.isArray(shape.it)) {
        const res = renderGroupToSvg(shape.it, frame, allowMulticolor, null, scale);
        if (res.markup) {
          layerContentParts.push(res.markup);
          totalScore += res.visibleScore;
        }
      }
    }
    if (!layerContentParts.length) continue;

    const layerTf = resolveLayerTransformChain(layer, layersByInd, frame, scale);
    const layerAttrs = [];
    if (layerTf) layerAttrs.push(`transform="${layerTf}"`);
    if (layerOpacity < 0.999) layerAttrs.push(`opacity="${fmt(layerOpacity)}"`);

    let inner = layerContentParts.join('');
    if (layer.hasMask && Array.isArray(layer.masksProperties) && layer.masksProperties.length > 0) {
      const maskId = `${idPrefix}-m${maskIdx++}`;
      const maskPaths = layer.masksProperties
        .map((m) => {
          const d = shapeToSvgD(evalShapeData(m.pt, frame), scale);
          return d ? `<path d="${d}" fill="${m.inv ? '#000' : '#fff'}"/>` : '';
        })
        .filter(Boolean)
        .join('');
      if (maskPaths) {
        const bg = layer.masksProperties.some((m) => m.inv) ? '<rect width="24" height="24" fill="#fff"/>' : '';
        defs.push(`<mask id="${maskId}">${bg}${maskPaths}</mask>`);
        inner = `<g mask="url(#${maskId})">${inner}</g>`;
      }
    }

    layerMarkups.push(layerAttrs.length ? `<g ${layerAttrs.join(' ')}>${inner}</g>` : inner);
  }

  const defsBlock = defs.length ? `<defs>${defs.join('')}</defs>` : '';
  const body = `${defsBlock}${layerMarkups.join('')}`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">${body}</svg>`;
  return { svg, totalScore, body };
}

function chooseCanonicalFrameAndSvg(lottie, iconId, allowMulticolor) {
  const ip = Number(lottie.ip ?? 0);
  const op = Number(lottie.op ?? 60);
  const candidates = [ip, Math.max(ip, op - 1), ip + (op - ip) * 0.5, ip + (op - ip) * 0.25];
  let best = renderLottieFrameToSvg(lottie, ip, iconId, allowMulticolor);
  // Prefer frame 0 if reasonably visible; only pick end/mid frame if frame 0 is blank or minimal
  if (best.totalScore < 0.5) {
    for (const f of candidates.slice(1)) {
      const cand = renderLottieFrameToSvg(lottie, f, iconId, allowMulticolor);
      if (cand.totalScore > best.totalScore) {
        best = cand;
      }
    }
  }
  return best;
}

// ---------- Color Mode Inspection ----------

function detectColorMode(lottie) {
  let multicolor = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object' || multicolor) return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if ((node.ty === 'st' || node.ty === 'fl') && node.c?.k && Array.isArray(node.c.k)) {
      const k = typeof node.c.k[0] === 'number' ? node.c.k : node.c.k[0]?.s;
      if (Array.isArray(k) && k.length >= 3) {
        const r = Math.round(k[0] * 255);
        const g = Math.round(k[1] * 255);
        const b = Math.round(k[2] * 255);
        const isBlack = r <= 45 && g <= 45 && b <= 45;
        const isWhite = r >= 245 && g >= 245 && b >= 245;
        if (!isBlack && !isWhite) {
          multicolor = true;
        }
      }
    }
    Object.values(node).forEach(walk);
  };
  walk(lottie);
  return multicolor ? 'multicolor' : 'monochrome';
}

// ---------- Discovery & Main Pipeline ----------

function normalizeIconId(filename) {
  const base = filename
    .replace(/\.(json|svg)$/i, '')
    .replace(/_[0-9a-f]{6,10}$/i, '')
    .replace(/__1__$/i, '');
  return base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
}

function buildTagsForId(id) {
  return id.split('-').filter(Boolean);
}

function main() {
  if (!fs.existsSync(SOURCE_AISTUDIO_DIR)) {
    throw new Error(`Source directory missing: ${SOURCE_AISTUDIO_DIR}`);
  }

  fs.mkdirSync(PACK_DIR, { recursive: true });
  fs.mkdirSync(LICENSES_DIR, { recursive: true });

  // Clean prior generated files inside PACK_DIR so stale removed assets never linger
  for (const existing of fs.readdirSync(PACK_DIR)) {
    if (existing.endsWith('.json') || existing.endsWith('.svg') || existing === 'static-svgs.ts') {
      fs.unlinkSync(path.join(PACK_DIR, existing));
    }
  }

  const allFiles = fs.readdirSync(SOURCE_AISTUDIO_DIR).sort();
  const seenHashes = new Map();
  const seenIds = new Set();
  const skippedFiles = [];
  const manifestAssets = [];
  let totalOutputBytes = 0;

  for (const filename of allFiles) {
    const fullPath = path.join(SOURCE_AISTUDIO_DIR, filename);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) continue;

    if (!filename.endsWith('.json')) {
      skippedFiles.push({ filename, reason: 'Non-Lottie raster/binary file skipped for UI icon registry' });
      continue;
    }

    const rawText = fs.readFileSync(fullPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      skippedFiles.push({ filename, reason: 'Invalid JSON' });
      continue;
    }

    if (!parsed || typeof parsed.v !== 'string' || !Array.isArray(parsed.layers) || typeof parsed.fr !== 'number') {
      skippedFiles.push({ filename, reason: 'Non-Lottie configuration/metadata JSON skipped' });
      continue;
    }

    const rawHash = crypto.createHash('sha256').update(rawText).digest('hex');
    if (seenHashes.has(rawHash)) {
      skippedFiles.push({ filename, reason: `Exact duplicate of ${seenHashes.get(rawHash)}` });
      continue;
    }
    seenHashes.set(rawHash, filename);

    let id = normalizeIconId(filename);
    if (seenIds.has(id)) {
      let n = 2;
      while (seenIds.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    seenIds.add(id);

    // Strip any JS expressions (e.g. error_cad7a014.json wiggle expression)
    const { value: sanitizedLottie, stripped } = stripLottieExpressions(parsed);
    const compactJson = JSON.stringify(sanitizedLottie);
    const jsonBytes = Buffer.byteLength(compactJson, 'utf8');
    if (jsonBytes > MAX_ASSET_BYTES) {
      throw new Error(`Asset ${id} exceeds 60 KB cap (${jsonBytes} bytes)`);
    }

    const colorMode = detectColorMode(sanitizedLottie);
    const allowMulticolor = colorMode === 'multicolor';
    const canonical = chooseCanonicalFrameAndSvg(sanitizedLottie, id, allowMulticolor);
    const sanitizedSvg = sanitizeSvgString(canonical.svg, {
      normalizeColorMode: colorMode,
      targetViewBox: '0 0 24 24',
    });
    const svgBytes = Buffer.byteLength(sanitizedSvg, 'utf8');

    fs.writeFileSync(path.join(PACK_DIR, `${id}.json`), compactJson, 'utf8');
    fs.writeFileSync(path.join(PACK_DIR, `${id}.svg`), sanitizedSvg, 'utf8');

    totalOutputBytes += jsonBytes + svgBytes;
    if (totalOutputBytes > MAX_TOTAL_BYTES) {
      throw new Error(`Total icon output size exceeded 10 MB cap (${totalOutputBytes} bytes)`);
    }

    const fps = Math.round((Number(sanitizedLottie.fr) || 30) * 100) / 100;
    const ip = Number(sanitizedLottie.ip ?? 0);
    const op = Number(sanitizedLottie.op ?? 60);
    const durationSec = Math.round(((op - ip) / fps) * 1000) / 1000;
    const loop = LOOP_DEFAULT_IDS.has(id);

    manifestAssets.push({
      id,
      pack: PACK_ID,
      license: 'MIT (user-verified open-source)',
      kind: 'animated',
      staticFallbackPath: `packs/${PACK_ID}/${id}.svg`,
      animatedPath: `packs/${PACK_ID}/${id}.json`,
      viewBox: '0 0 24 24',
      lottieViewBox: `0 0 ${sanitizedLottie.w ?? 32} ${sanitizedLottie.h ?? 32}`,
      colorMode,
      size: jsonBytes,
      staticSvgSize: svgBytes,
      fps,
      durationSec,
      loop,
      tags: buildTagsForId(id),
      ...(stripped.length > 0 ? { sanitizedNotes: `Stripped ${stripped.length} expression(s): ${stripped.join(', ')}` } : {}),
    });
  }

  // Optional custom SVG inbox (if user later drops packs in assets-inbox/)
  if (fs.existsSync(SOURCE_INBOX_DIR)) {
    const inboxEntries = fs.readdirSync(SOURCE_INBOX_DIR).sort();
    for (const entry of inboxEntries) {
      if (!entry.endsWith('.svg')) continue;
      const svgRaw = fs.readFileSync(path.join(SOURCE_INBOX_DIR, entry), 'utf8');
      const id = `custom-${normalizeIconId(entry)}`;
      const clean = sanitizeSvgString(svgRaw, { normalizeColorMode: 'monochrome', targetViewBox: '0 0 24 24' });
      const size = Buffer.byteLength(clean, 'utf8');
      if (size > MAX_ASSET_BYTES) throw new Error(`Inbox SVG ${id} exceeds 60 KB`);
      fs.writeFileSync(path.join(PACK_DIR, `${id}.svg`), clean, 'utf8');
      totalOutputBytes += size;
      manifestAssets.push({
        id,
        pack: PACK_ID,
        license: 'MIT (user-verified open-source)',
        kind: 'static',
        staticFallbackPath: `packs/${PACK_ID}/${id}.svg`,
        viewBox: '0 0 24 24',
        colorMode: 'monochrome',
        size,
        tags: buildTagsForId(id),
      });
    }
  }

  // Generate clean TS map of static SVG snapshots for fast/SSR use without fetch
  const svgMapEntries = manifestAssets
    .map((asset) => {
      const svg = fs.readFileSync(path.join(OUTPUT_ICONS_DIR, asset.staticFallbackPath), 'utf8');
      const innerMatch = svg.match(/<svg[^>]*>([\s\S]*)<\/svg>/i);
      const inner = innerMatch ? innerMatch[1] : '';
      return `  ${JSON.stringify(asset.id)}: ${JSON.stringify(inner)},`;
    })
    .join('\n');

  const staticSvgsTs = `// Auto-generated by scripts/icons/build.mjs — do not edit manually.\nexport const LOTTIE_STATIC_SVG_BODIES: Record<string, string> = {\n${svgMapEntries}\n};\n`;
  fs.writeFileSync(STATIC_SVGS_TS_PATH, staticSvgsTs, 'utf8');

  const licenseNotice = [
    'MIT License / User-Verified Open-Source Icon Assets',
    '',
    'The animated Lottie icon JSONs bundled in src/icons/packs/lottie-mit/ were provided',
    'by the project owner as open-source / MIT-licensed assets (Feather / UseAnimations geometry).',
    'All JS expressions were stripped and SVG snapshots normalized by scripts/icons/build.mjs.',
    '',
    'Static fallback icons are provided by lucide-react (ISC License, Feather-derived).',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(LICENSES_DIR, 'USER_VERIFIED_MIT.txt'), licenseNotice, 'utf8');

  const manifest = {
    schemaVersion: 1,
    generatedBy: 'scripts/icons/build.mjs',
    totalAssets: manifestAssets.length,
    totalOutputBytes,
    maxAssetBytes: MAX_ASSET_BYTES,
    maxTotalBytes: MAX_TOTAL_BYTES,
    packs: [
      {
        id: PACK_ID,
        name: 'Feather-Style Animated Lottie Icons',
        license: 'MIT (user-verified open-source)',
        licenseFile: 'licenses/USER_VERIFIED_MIT.txt',
        assetCount: manifestAssets.length,
        totalBytes: totalOutputBytes,
      },
      {
        id: 'lucide-react',
        name: 'Lucide React Static Fallback Pack',
        license: 'ISC',
        package: 'lucide-react@^0.545.0',
        viewBox: '0 0 24 24',
        colorMode: 'monochrome',
      },
    ],
    skippedSourceFiles: skippedFiles,
    assets: manifestAssets,
  };
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const mdLines = [
    '# Third-Party Icon Assets & Licenses',
    '',
    'Generated automatically by `scripts/icons/build.mjs` (idempotent).',
    '',
    '## Packs',
    '',
    `| Pack | Count | License | Total Size | Notes |`,
    `|---|---:|---|---:|---|`,
    `| \`${PACK_ID}\` | ${manifestAssets.length} | MIT (user-verified open-source) | ${(totalOutputBytes / 1024).toFixed(1)} KB | Lottie animations + extracted 24x24 normalized static SVGs; expressions stripped |`,
    `| \`lucide-react\` | Fallback UI chrome | ISC | npm package | Primary static 24x24 stroke icons for unmapped semantic slots |`,
    '',
    '## Sanitization Summary',
    '',
    `- Skipped non-icon / duplicate source files from \`public/assets/aistudio/\`: ${skippedFiles.length}`,
    `- Expressions stripped: ${manifestAssets.filter((a) => a.sanitizedNotes).map((a) => `${a.id} (${a.sanitizedNotes})`).join('; ') || 'None'}`,
    `- Multicolor assets preserved: ${manifestAssets.filter((a) => a.colorMode === 'multicolor').map((a) => a.id).join(', ') || 'None'}`,
    '',
    '## Assets',
    '',
    '| ID | Kind | Color Mode | FPS | Duration | Loop | Size (B) | Static SVG (B) |',
    '|---|---|---|---:|---:|---|---:|---:|',
    ...manifestAssets.map(
      (a) =>
        `| \`${a.id}\` | ${a.kind} | ${a.colorMode} | ${a.fps ?? '-'} | ${a.durationSec != null ? `${a.durationSec}s` : '-'} | ${a.loop ? 'yes' : 'once'} | ${a.size} | ${a.staticSvgSize ?? '-'} |`,
    ),
    '',
  ];
  fs.writeFileSync(THIRD_PARTY_MD_PATH, mdLines.join('\n'), 'utf8');

  console.log(
    JSON.stringify(
      {
        assetsBuilt: manifestAssets.length,
        skippedCount: skippedFiles.length,
        totalOutputBytes,
        totalOutputKB: Number((totalOutputBytes / 1024).toFixed(2)),
        expressionsStripped: manifestAssets.filter((a) => a.sanitizedNotes).map((a) => a.id),
        multicolor: manifestAssets.filter((a) => a.colorMode === 'multicolor').map((a) => a.id),
      },
      null,
      2,
    ),
  );
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  main();
}
