import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AppIcon,
  AnimatedIcon,
  SEMANTIC_ICONS,
  resolveToolSemanticIcon,
  MAX_CONCURRENT_ANIMATIONS,
  MAX_LOOP_DURATION_MS,
  animationScheduler,
  ReducedMotionOverrideContext,
} from '../test-dist/icons-registry.mjs';
import { sanitizeSvgString, stripLottieExpressions } from '../../../scripts/icons/build.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(APP_ROOT, '..', '..');
const ICONS_DIR = path.join(APP_ROOT, 'src', 'icons');
const PACK_DIR = path.join(ICONS_DIR, 'packs', 'lottie-mit');

function hasStringExpressionField(node) {
  if (Array.isArray(node)) {
    return node.some(hasStringExpressionField);
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'x' && typeof v === 'string') return true;
      if (hasStringExpressionField(v)) return true;
    }
  }
  return false;
}

test('icons.manifest.json, licenses, and pack files pass integrity and security checks', () => {
  const manifestPath = path.join(ICONS_DIR, 'icons.manifest.json');
  const thirdPartyPath = path.join(ICONS_DIR, 'THIRD_PARTY_ICONS.md');
  const licensePath = path.join(ICONS_DIR, 'licenses', 'USER_VERIFIED_MIT.txt');

  assert.ok(fs.existsSync(manifestPath), 'icons.manifest.json missing');
  assert.ok(fs.existsSync(thirdPartyPath), 'THIRD_PARTY_ICONS.md missing');
  assert.ok(fs.existsSync(licensePath), 'licenses/USER_VERIFIED_MIT.txt missing');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.totalAssets, 66);
  assert.equal(manifest.assets.length, 66);
  assert.ok(manifest.totalOutputBytes <= 10 * 1024 * 1024, 'Pack exceeds 10 MB cap');

  for (const asset of manifest.assets) {
    assert.ok(asset.id, 'Asset missing id');
    assert.ok(asset.license, `Asset ${asset.id} missing license`);
    assert.equal(asset.viewBox, '0 0 24 24', `Asset ${asset.id} viewBox normalized`);
    assert.ok(asset.size <= 60 * 1024, `Asset ${asset.id} exceeds 60 KB cap (${asset.size})`);
    assert.ok(typeof asset.fps === 'number' && asset.fps > 0, `Asset ${asset.id} missing fps`);
    assert.ok(typeof asset.durationSec === 'number' && asset.durationSec > 0, `Asset ${asset.id} missing durationSec`);
    assert.ok(typeof asset.loop === 'boolean', `Asset ${asset.id} missing loop`);
    assert.ok(asset.colorMode === 'monochrome' || asset.colorMode === 'multicolor');

    const jsonPath = path.join(PACK_DIR, `${asset.id}.json`);
    const svgPath = path.join(PACK_DIR, `${asset.id}.svg`);
    assert.ok(fs.existsSync(jsonPath), `Missing JSON for ${asset.id}`);
    assert.ok(fs.existsSync(svgPath), `Missing SVG for ${asset.id}`);

    const lottieData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(
      hasStringExpressionField(lottieData),
      false,
      `Asset ${asset.id} still contains a string JS expression field`,
    );

    const svgText = fs.readFileSync(svgPath, 'utf8');
    assert.match(svgText, /viewBox="0 0 24 24"/);
    assert.doesNotMatch(svgText, /<script|<foreignObject|onload=|onclick=|javascript:|href=["']https?:\/\//i);
  }
});

test('SVG sanitizer and Lottie expression stripper remove dangerous payloads cleanly', () => {
  const dirtySvg =
    '<svg viewBox="0 0 32 32" onload="alert(1)"><script>alert(1)</script><foreignObject><div>x</div></foreignObject><a href="javascript:alert(1)"><path d="M1 1 L10 10" stroke="#000" stroke-width="2" onclick="evil()" /></a><image href="https://evil.example/x.png"/></svg>';
  const clean = sanitizeSvgString(dirtySvg, { normalizeColorMode: 'monochrome', targetViewBox: '0 0 24 24' });
  assert.doesNotMatch(clean, /<script|<foreignObject|<image|onload=|onclick=|javascript:|href=["']https?:\/\//i);
  assert.match(clean, /viewBox="0 0 24 24"/);
  assert.match(clean, /stroke="currentColor"/);

  const lottieSample = {
    layers: [
      {
        ks: {
          p: {
            a: 1,
            x: 'var $bm_rt = time * 10;',
            k: [{ t: 0, s: [0, 0], o: { x: [0.2], y: [0.1] }, i: { x: [0.8], y: [0.9] } }],
          },
        },
      },
    ],
  };
  const { value, stripped } = stripLottieExpressions(lottieSample);
  assert.equal(stripped.length, 1);
  assert.equal(hasStringExpressionField(value), false);
  assert.deepEqual(value.layers[0].ks.p.k[0].o.x, [0.2]);
});

test('scripts/icons/build.mjs is idempotent across consecutive runs', () => {
  const buildScript = path.join(REPO_ROOT, 'scripts', 'icons', 'build.mjs');
  const manifestPath = path.join(ICONS_DIR, 'icons.manifest.json');
  const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');

  execFileSync(process.execPath, [buildScript], { cwd: REPO_ROOT, stdio: 'pipe' });
  const hashAfterRun1 = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');

  execFileSync(process.execPath, [buildScript], { cwd: REPO_ROOT, stdio: 'pipe' });
  const hashAfterRun2 = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');

  assert.equal(hashBefore, hashAfterRun1, 'Manifest changed on build run 1');
  assert.equal(hashAfterRun1, hashAfterRun2, 'Manifest not idempotent across consecutive runs');
});

test('All SEMANTIC_ICONS render valid SVG markup and enforce accessibility attributes', () => {
  const keys = Object.keys(SEMANTIC_ICONS);
  assert.ok(keys.length >= 100, `Expected semantic registry coverage, found ${keys.length}`);

  for (const name of keys) {
    const decorativeHtml = renderToStaticMarkup(createElement(AppIcon, { name, size: 16 }));
    assert.match(decorativeHtml, /^<svg\b/, `${name} should render an <svg>`);
    assert.match(decorativeHtml, /aria-hidden="true"/, `${name} should be aria-hidden by default`);
    assert.doesNotMatch(decorativeHtml, /role="img"/, `${name} decorative should not have role=img`);
  }

  const labeledHtml = renderToStaticMarkup(
    createElement(AppIcon, { name: 'states.error', size: 18, tone: 'danger', label: 'Execution error' }),
  );
  assert.match(labeledHtml, /role="img"/);
  assert.match(labeledHtml, /aria-label="Execution error"/);
  assert.doesNotMatch(labeledHtml, /aria-hidden="true"/);

  // Unknown semantic key gracefully falls back to HelpCircle <svg>
  const fallbackHtml = renderToStaticMarkup(createElement(AppIcon, { name: 'nonexistent.icon.key' }));
  assert.match(fallbackHtml, /^<svg\b/);
  assert.match(fallbackHtml, /aria-hidden="true"/);
});

test('Every action, role, and mode defines both a static icon and a valid animated pack asset', () => {
  for (const [key, entry] of Object.entries(SEMANTIC_ICONS)) {
    if (key.startsWith('tools.') || key.startsWith('modes.') || key.startsWith('roles.')) {
      assert.ok(entry.lucide, `${key} missing static lucide icon`);
      assert.ok(entry.animatedId, `${key} missing animatedId`);
      const jsonPath = path.join(PACK_DIR, `${entry.animatedId}.json`);
      assert.ok(fs.existsSync(jsonPath), `${key} animatedId "${entry.animatedId}" missing pack asset`);
    }
  }

  // Known agent action names resolve to dedicated per-action semantic icons
  assert.equal(resolveToolSemanticIcon('read_file'), 'tools.read');
  assert.equal(resolveToolSemanticIcon('edit_file'), 'tools.edit');
  assert.equal(resolveToolSemanticIcon('write_file'), 'tools.create');
  assert.equal(resolveToolSemanticIcon('delete_file'), 'tools.delete');
  assert.equal(resolveToolSemanticIcon('rename_file'), 'tools.rename');
  assert.equal(resolveToolSemanticIcon('search_code'), 'tools.search');
  assert.equal(resolveToolSemanticIcon('google_search'), 'tools.webSearch');
  assert.equal(resolveToolSemanticIcon('url_context'), 'tools.urlContext');
  assert.equal(resolveToolSemanticIcon('code_execution'), 'tools.codeExecution');
  assert.equal(resolveToolSemanticIcon('run_command'), 'tools.command');
  assert.equal(resolveToolSemanticIcon('start_process'), 'tools.process');
  assert.equal(resolveToolSemanticIcon('update_plan'), 'tools.plan');
  assert.equal(resolveToolSemanticIcon('preview_screenshot'), 'tools.screenshot');
  assert.equal(resolveToolSemanticIcon('run_typecheck'), 'tools.test');
  assert.equal(resolveToolSemanticIcon('run_build'), 'tools.build');
  assert.equal(resolveToolSemanticIcon('create_proposal'), 'tools.proposal');
  assert.equal(resolveToolSemanticIcon('git_commit'), 'tools.gitCommit');
  assert.equal(resolveToolSemanticIcon('git_status'), 'tools.gitStatus');
});

test('AnimatedIcon respects prefers-reduced-motion, running-only state policy, and scheduler limits', () => {
  assert.equal(MAX_CONCURRENT_ANIMATIONS, 4);
  assert.equal(MAX_LOOP_DURATION_MS, 8000);

  // Reduced motion renders static fallback
  const reducedHtml = renderToStaticMarkup(
    createElement(
      ReducedMotionOverrideContext.Provider,
      { value: true },
      createElement(AnimatedIcon, { name: 'states.running', state: 'running', mode: 'loop', size: 16 }),
    ),
  );
  assert.match(reducedHtml, /data-icon-animated="false"/);
  assert.match(reducedHtml, /data-reduced-motion="true"/);
  assert.match(reducedHtml, /<svg\b/);

  // Non-running states (idle, paused, success, error, empty, active) stay static
  for (const state of ['idle', 'paused', 'success', 'error', 'empty', 'active']) {
    const html = renderToStaticMarkup(
      createElement(AnimatedIcon, { name: 'tools.edit', state, size: 16 }),
    );
    assert.match(html, /data-icon-animated="false"/, `state "${state}" should stay static`);
    assert.match(html, /<svg\b/);
  }

  // Scheduler enforces max 4 concurrent slots
  animationScheduler.clear();
  assert.equal(animationScheduler.acquire('a1'), true);
  assert.equal(animationScheduler.acquire('a2'), true);
  assert.equal(animationScheduler.acquire('a3'), true);
  assert.equal(animationScheduler.acquire('a4'), true);
  assert.equal(animationScheduler.acquire('a5'), false);
  assert.equal(animationScheduler.getActiveCount(), 4);
  animationScheduler.release('a2');
  assert.equal(animationScheduler.acquire('a5'), true);
  assert.equal(animationScheduler.getActiveCount(), 4);
  animationScheduler.clear();
});

test('Custom app files do not import lucide-react directly outside icons/ui/brand boundaries', () => {
  const srcDir = path.join(APP_ROOT, 'src');
  const allowedPaths = new Set([
    path.join(srcDir, 'icons', 'AppIcon.tsx'),
    path.join(srcDir, 'icons', 'semantic-map.ts'),
    path.join(srcDir, 'components', 'agent-ui-foundation.tsx'),
  ]);

  function walk(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'packs' || entry.name === 'licenses' || entry.name === 'ui') continue;
        out.push(...walk(full));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  for (const file of walk(srcDir)) {
    if (allowedPaths.has(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"]lucide-react['"]/.test(text),
      false,
      `Direct lucide-react import found in ${path.relative(APP_ROOT, file)}`,
    );
  }
});
