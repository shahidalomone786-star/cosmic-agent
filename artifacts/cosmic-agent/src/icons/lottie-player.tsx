import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { MAX_LOOP_DURATION_MS } from './animation-scheduler';

export interface LottieJsonShape {
  v?: string;
  fr?: number;
  ip?: number;
  op?: number;
  w?: number;
  h?: number;
  layers?: LottieLayer[];
}

interface LottieKeyframe {
  t: number;
  s?: unknown;
  e?: unknown;
  h?: number;
  i?: { x?: number | number[]; y?: number | number[] };
  o?: { x?: number | number[]; y?: number | number[] };
}

interface LottieProp {
  a?: number;
  k?: unknown;
}

interface LottieTransform {
  p?: LottieProp;
  a?: LottieProp;
  s?: LottieProp;
  r?: LottieProp | number;
  o?: LottieProp;
}

interface LottieGradientColor {
  p?: number;
  k?: LottieProp;
}

interface LottieShapeItem {
  ty?: string;
  it?: LottieShapeItem[];
  ks?: LottieProp & LottieTransform;
  c?: LottieProp;
  o?: LottieProp;
  w?: LottieProp;
  r?: number | LottieProp;
  lc?: number;
  lj?: number;
  s?: LottieProp;
  e?: LottieProp;
  p?: LottieProp;
  a?: LottieProp;
  g?: LottieGradientColor;
  t?: number;
}

interface LottieMask {
  inv?: boolean;
  pt?: LottieProp;
}

interface LottieLayer {
  ind?: number;
  parent?: number;
  ty?: number;
  ip?: number;
  op?: number;
  ks?: LottieTransform;
  shapes?: LottieShapeItem[];
  hasMask?: boolean;
  masksProperties?: LottieMask[];
}

interface BezierShape {
  c?: boolean;
  v?: number[][];
  i?: number[][];
  o?: number[][];
}

function solveCubicBezier(x1: number, y1: number, x2: number, y2: number, u: number): number {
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

function evalScalarOrArray(prop: LottieProp | undefined, frame: number, fallback: unknown): unknown {
  if (!prop) return fallback;
  if (prop.a === 0 || !Array.isArray(prop.k) || typeof prop.k[0] === 'number') {
    return prop.k !== undefined ? prop.k : fallback;
  }
  const kfs = prop.k as LottieKeyframe[];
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
        return sVal.map((sv: number, idx: number) => {
          const ev = Number(eVal[idx] ?? sv);
          const x1 = Array.isArray(ox) ? (ox[idx] ?? ox[0] ?? 0) : (ox ?? 0);
          const y1 = Array.isArray(oy) ? (oy[idx] ?? oy[0] ?? 0) : (oy ?? 0);
          const x2 = Array.isArray(ix) ? (ix[idx] ?? ix[0] ?? 1) : (ix ?? 1);
          const y2 = Array.isArray(iy) ? (iy[idx] ?? iy[0] ?? 1) : (iy ?? 1);
          const p = solveCubicBezier(Number(x1), Number(y1), Number(x2), Number(y2), u);
          return sv + (ev - sv) * p;
        });
      }
      if (typeof sVal === 'number' && typeof eVal === 'number') {
        const x1 = Array.isArray(cur.o?.x) ? cur.o.x[0] : (cur.o?.x ?? 0);
        const y1 = Array.isArray(cur.o?.y) ? cur.o.y[0] : (cur.o?.y ?? 0);
        const x2 = Array.isArray(cur.i?.x) ? cur.i.x[0] : (cur.i?.x ?? 1);
        const y2 = Array.isArray(cur.i?.y) ? cur.i.y[0] : (cur.i?.y ?? 1);
        const p = solveCubicBezier(Number(x1), Number(y1), Number(x2), Number(y2), u);
        return sVal + (eVal - sVal) * p;
      }
      return sVal;
    }
  }
  const last = kfs[kfs.length - 1];
  return last.s ?? last.e ?? fallback;
}

function evalNum(prop: LottieProp | number | undefined, frame: number, fallback = 0): number {
  if (typeof prop === 'number') return prop;
  const v = evalScalarOrArray(prop, frame, fallback);
  return Array.isArray(v) ? Number(v[0] ?? fallback) : Number(v ?? fallback);
}

function evalVec(prop: LottieProp | undefined, frame: number, fallback: [number, number] = [0, 0]): [number, number] {
  const v = evalScalarOrArray(prop, frame, fallback);
  if (Array.isArray(v)) return [Number(v[0] ?? fallback[0]), Number(v[1] ?? fallback[1])];
  return fallback;
}

function evalShapeData(prop: LottieProp | undefined, frame: number): BezierShape | null {
  if (!prop) return null;
  if (prop.a === 0 || (prop.k && !Array.isArray(prop.k))) {
    return (prop.k as BezierShape) ?? null;
  }
  const kfs = prop.k as LottieKeyframe[];
  if (!Array.isArray(kfs) || !kfs.length) return null;
  const pickShape = (val: unknown): BezierShape | null =>
    (Array.isArray(val) ? (val[0] as BezierShape) : (val as BezierShape)) ?? null;
  if (frame <= kfs[0].t) return pickShape(kfs[0].s);
  for (let i = 0; i < kfs.length - 1; i++) {
    const cur = kfs[i];
    const next = kfs[i + 1];
    if (frame >= cur.t && frame <= next.t) {
      const s = pickShape(cur.s);
      const e = pickShape(cur.e ?? next.s);
      if (cur.h === 1 || !s || !e || !s.v || !e.v || s.v.length !== e.v.length) return s;
      const u = next.t > cur.t ? (frame - cur.t) / (next.t - cur.t) : 1;
      const x1 = Array.isArray(cur.o?.x) ? cur.o.x[0] : (cur.o?.x ?? 0);
      const y1 = Array.isArray(cur.o?.y) ? cur.o.y[0] : (cur.o?.y ?? 0);
      const x2 = Array.isArray(cur.i?.x) ? cur.i.x[0] : (cur.i?.x ?? 1);
      const y2 = Array.isArray(cur.i?.y) ? cur.i.y[0] : (cur.i?.y ?? 1);
      const p = solveCubicBezier(Number(x1), Number(y1), Number(x2), Number(y2), u);
      const lerp2 = (a: number[], b: number[]) => [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];
      return {
        c: s.c,
        v: s.v.map((pt, idx) => lerp2(pt, e.v![idx])),
        i: (s.i ?? []).map((pt, idx) => lerp2(pt, (e.i ?? [])[idx] ?? pt)),
        o: (s.o ?? []).map((pt, idx) => lerp2(pt, (e.o ?? [])[idx] ?? pt)),
      };
    }
  }
  const last = kfs[kfs.length - 1];
  return pickShape(last.s ?? last.e);
}

function fmt(n: number): string {
  return Number(n.toFixed(3)).toString();
}

function shapeToSvgD(shape: BezierShape | null, coordScale: number): string {
  if (!shape || !Array.isArray(shape.v) || shape.v.length === 0) return '';
  const { v, i = [], o = [], c } = shape;
  const parts = [`M${fmt(v[0][0] * coordScale)},${fmt(v[0][1] * coordScale)}`];
  for (let idx = 1; idx < v.length; idx++) {
    const p0 = v[idx - 1];
    const p1 = v[idx];
    const o0 = o[idx - 1] ?? [0, 0];
    const i1 = i[idx] ?? [0, 0];
    if (Math.abs(o0[0]) < 1e-4 && Math.abs(o0[1]) < 1e-4 && Math.abs(i1[0]) < 1e-4 && Math.abs(i1[1]) < 1e-4) {
      parts.push(`L${fmt(p1[0] * coordScale)},${fmt(p1[1] * coordScale)}`);
    } else {
      parts.push(
        `C${fmt((p0[0] + o0[0]) * coordScale)},${fmt((p0[1] + o0[1]) * coordScale)} ${fmt((p1[0] + i1[0]) * coordScale)},${fmt((p1[1] + i1[1]) * coordScale)} ${fmt(p1[0] * coordScale)},${fmt(p1[1] * coordScale)}`,
      );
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
      parts.push(
        `C${fmt((p0[0] + o0[0]) * coordScale)},${fmt((p0[1] + o0[1]) * coordScale)} ${fmt((p1[0] + i1[0]) * coordScale)},${fmt((p1[1] + i1[1]) * coordScale)} ${fmt(p1[0] * coordScale)},${fmt(p1[1] * coordScale)}Z`,
      );
    }
  }
  return parts.join('');
}

function rgbToHexOrCurrent(rgbArr: unknown, allowMulticolor: boolean): string {
  if (!Array.isArray(rgbArr)) return 'currentColor';
  const r = Math.round((Number(rgbArr[0]) || 0) * 255);
  const g = Math.round((Number(rgbArr[1]) || 0) * 255);
  const b = Math.round((Number(rgbArr[2]) || 0) * 255);
  if (r <= 45 && g <= 45 && b <= 45) return 'currentColor';
  if (!allowMulticolor && r >= 245 && g >= 245 && b >= 245) return '#ffffff';
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function buildTransformAttr(tr: LottieTransform | undefined, frame: number, coordScale: number): string {
  if (!tr) return '';
  const p = evalVec(tr.p, frame, [0, 0]);
  const a = evalVec(tr.a, frame, [0, 0]);
  const s = evalVec(tr.s, frame, [100, 100]);
  const r = evalNum(tr.r, frame, 0);
  const ops: string[] = [];
  if (Math.abs(p[0]) > 1e-4 || Math.abs(p[1]) > 1e-4) {
    ops.push(`translate(${fmt(p[0] * coordScale)},${fmt(p[1] * coordScale)})`);
  }
  if (Math.abs(r) > 1e-4) ops.push(`rotate(${fmt(r)})`);
  if (Math.abs(s[0] - 100) > 1e-4 || Math.abs(s[1] - 100) > 1e-4) {
    ops.push(`scale(${fmt(s[0] / 100)},${fmt(s[1] / 100)})`);
  }
  if (Math.abs(a[0]) > 1e-4 || Math.abs(a[1]) > 1e-4) {
    ops.push(`translate(${fmt(-a[0] * coordScale)},${fmt(-a[1] * coordScale)})`);
  }
  return ops.join(' ');
}

function resolveLayerTransformChain(
  layer: LottieLayer,
  layersByInd: Map<number, LottieLayer>,
  frame: number,
  coordScale: number,
): string {
  const chain: string[] = [];
  let cur: LottieLayer | undefined = layer;
  const visited = new Set<number>();
  while (cur) {
    if (cur.ind != null) {
      if (visited.has(cur.ind)) break;
      visited.add(cur.ind);
    }
    const tf = buildTransformAttr(cur.ks, frame, coordScale);
    if (tf) chain.unshift(tf);
    cur = cur.parent != null ? layersByInd.get(cur.parent) : undefined;
  }
  return chain.join(' ');
}

interface TrimState {
  s: number;
  e: number;
  o: number;
}

function buildGradientDef(
  gs: LottieShapeItem,
  frame: number,
  coordScale: number,
  gradId: string,
): string | null {
  const stopCount = Math.max(0, Number(gs.g?.p ?? 0));
  const rawArr = evalScalarOrArray(gs.g?.k, frame, null);
  if (!Array.isArray(rawArr) || stopCount <= 0 || rawArr.length < stopCount * 4) {
    return null;
  }
  const s = evalVec(gs.s, frame, [0, 0]);
  const e = evalVec(gs.e, frame, [100, 0]);
  const stops: string[] = [];
  for (let idx = 0; idx < stopCount; idx += 1) {
    const base = idx * 4;
    const offset = Math.max(0, Math.min(1, Number(rawArr[base] ?? 0)));
    const r = Math.max(0, Math.min(255, Math.round((Number(rawArr[base + 1]) || 0) * 255)));
    const g = Math.max(0, Math.min(255, Math.round((Number(rawArr[base + 2]) || 0) * 255)));
    const b = Math.max(0, Math.min(255, Math.round((Number(rawArr[base + 3]) || 0) * 255)));
    const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    stops.push(`<stop offset="${fmt(offset * 100)}%" stop-color="${hex}"/>`);
  }
  if (gs.t === 2) {
    const dx = (e[0] - s[0]) * coordScale;
    const dy = (e[1] - s[1]) * coordScale;
    const radius = Math.max(0.01, Math.hypot(dx, dy));
    return `<radialGradient id="${gradId}" gradientUnits="userSpaceOnUse" cx="${fmt(s[0] * coordScale)}" cy="${fmt(s[1] * coordScale)}" r="${fmt(radius)}">${stops.join('')}</radialGradient>`;
  }
  return `<linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="${fmt(s[0] * coordScale)}" y1="${fmt(s[1] * coordScale)}" x2="${fmt(e[0] * coordScale)}" y2="${fmt(e[1] * coordScale)}">${stops.join('')}</linearGradient>`;
}

function renderGroup(
  items: LottieShapeItem[],
  frame: number,
  allowMulticolor: boolean,
  trimOverride: TrimState | null,
  coordScale: number,
  defs: string[],
  idPrefix: string,
  gradCounter: { value: number },
  minStrokeWidth: number,
): string {
  const paths: string[] = [];
  const strokes: LottieShapeItem[] = [];
  let fill: LottieShapeItem | null = null;
  let tr: LottieTransform | undefined;
  let localTrim = trimOverride;

  for (const item of items) {
    if (item.ty === 'tr') tr = item;
    else if (item.ty === 'st' || item.ty === 'gs') strokes.push(item);
    else if (item.ty === 'fl') fill = item;
    else if (item.ty === 'tm') {
      localTrim = {
        s: evalNum(item.s, frame, 0),
        e: evalNum(item.e, frame, 100),
        o: evalNum(item.o, frame, 0),
      };
    }
  }

  const innerElements: string[] = [];
  for (const item of items) {
    if (item.ty === 'sh') {
      const d = shapeToSvgD(evalShapeData(item.ks, frame), coordScale);
      if (d) paths.push(d);
    } else if (item.ty === 'gr' && Array.isArray(item.it)) {
      const sub = renderGroup(
        item.it,
        frame,
        allowMulticolor,
        localTrim,
        coordScale,
        defs,
        idPrefix,
        gradCounter,
        minStrokeWidth,
      );
      if (sub) innerElements.push(sub);
    }
  }

  const drawMarkup: string[] = [];
  for (const d of paths) {
    // Render fill if present
    if (fill) {
      const fo = evalNum(fill.o, frame, 100) / 100;
      if (fo > 0.01) {
        const fc = rgbToHexOrCurrent(evalScalarOrArray(fill.c, frame, [0, 0, 0]), allowMulticolor);
        const fillAttrs = [`d="${d}"`, `fill="${fc}"`];
        if (fo < 0.999) fillAttrs.push(`fill-opacity="${fmt(fo)}"`);
        if (fill.r === 2) fillAttrs.push('fill-rule="evenodd"');
        // Combine with single solid stroke when there is exactly one non-gradient stroke
        if (strokes.length === 1 && strokes[0].ty === 'st') {
          const stroke = strokes[0];
          const so = evalNum(stroke.o, frame, 100) / 100;
          const rawSw = evalNum(stroke.w, frame, 2) * coordScale;
          const sw = minStrokeWidth > 0 ? Math.max(minStrokeWidth, rawSw) : rawSw;
          let trimmedOut = false;
          if (localTrim) {
            const start = Math.min(localTrim.s, localTrim.e);
            const end = Math.max(localTrim.s, localTrim.e);
            const span = Math.max(0, Math.min(100, end - start));
            if (span <= 0.05) {
              trimmedOut = true;
            } else if (span < 99.95) {
              const offsetNorm = (((start + localTrim.o / 3.6) % 100) + 100) % 100;
              fillAttrs.push('pathLength="100"');
              fillAttrs.push(`stroke-dasharray="${fmt(span)} ${fmt(100 - span + 0.01)}"`);
              if (Math.abs(offsetNorm) > 0.01) {
                fillAttrs.push(`stroke-dashoffset="${fmt(-offsetNorm)}"`);
              }
            }
          }
          if (!trimmedOut && so > 0.01 && sw > 0) {
            const sc = rgbToHexOrCurrent(evalScalarOrArray(stroke.c, frame, [0, 0, 0]), allowMulticolor);
            fillAttrs.push(`stroke="${sc}"`);
            fillAttrs.push(`stroke-width="${fmt(sw)}"`);
            fillAttrs.push(`stroke-linecap="${stroke.lc === 1 ? 'butt' : stroke.lc === 3 ? 'square' : 'round'}"`);
            fillAttrs.push(`stroke-linejoin="${stroke.lj === 1 ? 'miter' : stroke.lj === 3 ? 'bevel' : 'round'}"`);
            if (so < 0.999) fillAttrs.push(`stroke-opacity="${fmt(so)}"`);
          }
          drawMarkup.push(`<path ${fillAttrs.join(' ')}/>`);
          continue;
        }
        drawMarkup.push(`<path ${fillAttrs.join(' ')}/>`);
      }
    }

    // Render each stroke (solid `st` or gradient `gs`)
    for (const stroke of strokes) {
      const so = evalNum(stroke.o, frame, 100) / 100;
      const rawSw = evalNum(stroke.w, frame, 2) * coordScale;
      const sw = minStrokeWidth > 0 ? Math.max(minStrokeWidth, rawSw) : rawSw;
      if (so <= 0.01 || sw <= 0) continue;

      const attrs = [`d="${d}"`, 'fill="none"'];
      if (localTrim) {
        const start = Math.min(localTrim.s, localTrim.e);
        const end = Math.max(localTrim.s, localTrim.e);
        const span = Math.max(0, Math.min(100, end - start));
        if (span <= 0.05) continue;
        if (span < 99.95) {
          const offsetNorm = (((start + localTrim.o / 3.6) % 100) + 100) % 100;
          attrs.push('pathLength="100"');
          attrs.push(`stroke-dasharray="${fmt(span)} ${fmt(100 - span + 0.01)}"`);
          if (Math.abs(offsetNorm) > 0.01) {
            attrs.push(`stroke-dashoffset="${fmt(-offsetNorm)}"`);
          }
        }
      }

      if (stroke.ty === 'gs') {
        const gradId = `${idPrefix}-g${gradCounter.value++}`;
        const gradDef = buildGradientDef(stroke, frame, coordScale, gradId);
        if (!gradDef) continue;
        defs.push(gradDef);
        attrs.push(`stroke="url(#${gradId})"`);
      } else {
        const sc = rgbToHexOrCurrent(evalScalarOrArray(stroke.c, frame, [0, 0, 0]), allowMulticolor);
        attrs.push(`stroke="${sc}"`);
      }
      attrs.push(`stroke-width="${fmt(sw)}"`);
      attrs.push(`stroke-linecap="${stroke.lc === 1 ? 'butt' : stroke.lc === 3 ? 'square' : 'round'}"`);
      attrs.push(`stroke-linejoin="${stroke.lj === 1 ? 'miter' : stroke.lj === 3 ? 'bevel' : 'round'}"`);
      if (so < 0.999) attrs.push(`stroke-opacity="${fmt(so)}"`);
      drawMarkup.push(`<path ${attrs.join(' ')}/>`);
    }
  }

  const allChildren = [...innerElements, ...drawMarkup].join('');
  if (!allChildren) return '';

  const groupAttrs: string[] = [];
  const tf = buildTransformAttr(tr, frame, coordScale);
  if (tf) groupAttrs.push(`transform="${tf}"`);
  const go = tr ? evalNum(tr.o, frame, 100) / 100 : 1;
  if (go < 0.01) return '';
  if (go < 0.999) groupAttrs.push(`opacity="${fmt(go)}"`);
  return groupAttrs.length ? `<g ${groupAttrs.join(' ')}>${allChildren}</g>` : allChildren;
}

export function renderLottieFrameMarkup(
  lottie: LottieJsonShape,
  frame: number,
  idPrefix: string,
  allowMulticolor = true,
  minStrokeWidth = 0,
): string {
  const layersByInd = new Map<number, LottieLayer>();
  for (const l of lottie.layers ?? []) {
    if (l.ind != null) layersByInd.set(l.ind, l);
  }
  const defs: string[] = [];
  const layerMarkups: string[] = [];
  const scale = 24 / (lottie.w || 32);
  const orderedLayers = [...(lottie.layers ?? [])].reverse();
  let maskIdx = 0;
  const gradCounter = { value: 0 };

  for (const layer of orderedLayers) {
    if (layer.ty !== 4) continue;
    const ip = layer.ip ?? 0;
    const op = layer.op ?? lottie.op ?? 60;
    if (frame < ip || frame > op) continue;

    const layerOpacity = evalNum(layer.ks?.o, frame, 100) / 100;
    if (layerOpacity < 0.01) continue;

    // Support layer-level Trim Paths (`ty: 'tm'`) that apply to sibling shape groups
    let layerTrim: TrimState | null = null;
    for (const shape of layer.shapes ?? []) {
      if (shape.ty === 'tm') {
        layerTrim = {
          s: evalNum(shape.s, frame, 0),
          e: evalNum(shape.e, frame, 100),
          o: evalNum(shape.o, frame, 0),
        };
      }
    }

    const layerContentParts: string[] = [];
    for (const shape of layer.shapes ?? []) {
      if (shape.ty === 'gr' && Array.isArray(shape.it)) {
        const res = renderGroup(
          shape.it,
          frame,
          allowMulticolor,
          layerTrim,
          scale,
          defs,
          idPrefix,
          gradCounter,
          minStrokeWidth,
        );
        if (res) layerContentParts.push(res);
      }
    }
    if (!layerContentParts.length) continue;

    const layerTf = resolveLayerTransformChain(layer, layersByInd, frame, scale);
    const layerAttrs: string[] = [];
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
  return `${defsBlock}${layerMarkups.join('')}`;
}

export interface LottiePlayerProps {
  animationData: LottieJsonShape;
  size: number;
  mode: 'once' | 'loop';
  paused?: boolean;
  /** When true, loop runs continuously without hitting the 8s icon-budget cap. */
  continuous?: boolean;
  /** Optional initial/static frame used on first render or when paused. */
  initialFrame?: number;
  /** Minimum stroke width in 24x24 viewBox units (helps thin 400px+ designs stay visible at small sizes). */
  minStrokeWidth?: number;
  className?: string;
  label?: string;
  onComplete?: () => void;
}

export function LottiePlayer({
  animationData,
  size,
  mode,
  paused = false,
  continuous = false,
  initialFrame,
  minStrokeWidth = 0,
  className = '',
  label,
  onComplete,
}: LottiePlayerProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const ip = Number(animationData.ip ?? 0);
  const op = Number(animationData.op ?? 60);
  const fr = Number(animationData.fr ?? 30) || 30;
  const totalFrames = Math.max(1, op - ip);
  const durationMs = (totalFrames / fr) * 1000;
  const resolvedInitialFrame =
    typeof initialFrame === 'number' && Number.isFinite(initialFrame)
      ? Math.max(ip, Math.min(op, initialFrame))
      : ip;

  const [frame, setFrame] = useState<number>(resolvedInitialFrame);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    if (paused) {
      setFrame(resolvedInitialFrame);
      return;
    }
    let rafId = 0;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = now - startTime;
      if (mode === 'loop') {
        if (!continuous && elapsed >= MAX_LOOP_DURATION_MS) {
          // Enforce <= 8 s continuous loop cap cleanly on a visible frame
          const finalFrame = ip + (((MAX_LOOP_DURATION_MS % durationMs) / durationMs) * totalFrames);
          setFrame(finalFrame);
          onCompleteRef.current?.();
          return;
        }
        const cyclePos = (elapsed % durationMs) / durationMs;
        setFrame(ip + cyclePos * totalFrames);
        rafId = window.requestAnimationFrame(tick);
      } else {
        const progress = Math.min(1, elapsed / durationMs);
        setFrame(ip + progress * totalFrames);
        if (progress < 1) {
          rafId = window.requestAnimationFrame(tick);
        } else {
          onCompleteRef.current?.();
        }
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [animationData, ip, op, fr, totalFrames, durationMs, mode, paused, continuous, resolvedInitialFrame]);

  const innerMarkup = useMemo(
    () => renderLottieFrameMarkup(animationData, frame, uid, true, minStrokeWidth),
    [animationData, frame, uid, minStrokeWidth],
  );

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      dangerouslySetInnerHTML={{ __html: innerMarkup }}
    />
  );
}

export default LottiePlayer;
