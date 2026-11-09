# Cosmic Agent — iOS27-Inspired Observatory Transformation

**Date:** 2026-09-23  
**Scope:** Frontend visual system and interaction treatment only
**Artifact:** `artifacts/cosmic-agent`

## Product direction

Cosmic Agent is a private, reviewable AI coding workspace. The interface now
reads as a developer observatory: deep, precise, layered, and high-signal rather
than a generic AI chat dashboard.

The implementation keeps the existing React/Vite structure, CSS custom-property
architecture, Lucide icon set, CodeMirror editor, and product behavior. No
backend route, provider, persistence, authentication, repository permission, or
agent execution behavior was changed.

## Principles adopted

The iOS27 reference was used for principles rather than copied branding or
assets:

- layered materials with explicit surface roles;
- controlled translucency and blur reserved for chrome, drawers, and overlays;
- clear edge treatment and elevation between adjacent layers;
- rounded geometry with stronger separation for floating decisions;
- typography that communicates hierarchy before decoration;
- focused, pressed, disabled, loading, success, warning, and error states;
- reduced-motion and reduced-transparency fallbacks;
- responsive behavior that rethinks navigation and panel composition on mobile.

The resulting identity is distinct to Cosmic Agent: a midnight observatory
palette with periwinkle, cyan, mint, amber, and rose signal colors.

## What changed

### Material system

`artifacts/cosmic-agent/src/index.css` now defines stepped material roles for
base, ultra-thin, thin, regular, thick, ultra-thick, elevated, floating, modal,
and control surfaces. Each role has intentional opacity, blur, edge, shadow, and
contrast behavior instead of applying identical glass everywhere.

Dense code, editor, log, and file surfaces use near-opaque backgrounds for
readability. Headers, menus, drawers, dialogs, and floating controls receive
stronger separation and elevation. A grain layer is intentionally subtle and
is disabled or reduced for reduced-transparency preferences.

### Workspace and chat

- Redesigned the sidebar, project switcher, conversation history, header, status
  controls, empty state, prompt cards, messages, code blocks, and composer.
- Reworked mode and model selectors into raised control surfaces with selected,
  hover, pressed, focus, and disabled states.
- Added more deliberate chat width, spacing rhythm, rounded geometry, and
  responsive safe-area handling.
- Preserved existing mode names, approval language, API calls, and runtime
  state transitions.

### Agent, Ruflo, repository, editor, and Control Center

- Applied the material hierarchy to agent timelines, Ruflo activity, proposals,
  preview surfaces, repository panels, file explorer, editor, and error states.
- Improved visual grouping between headers, telemetry, statuses, content, and
  actions without changing any data or execution behavior.
- Kept code/editor surfaces calmer and more opaque than floating UI.
- Preserved mobile drawers and fixed modal layering for optional panels.

### Entry and supporting screens

- Reworked auth and anonymous entry surfaces to share the new observatory
  language while remaining visually distinct.
- Updated inputs, primary/secondary actions, errors, focus rings, and loading
  states.
- Applied the same language to the file explorer and Control Center so supporting
  screens do not fall back to the old flat palette.

### Accessibility, motion, and performance

- Existing semantic controls, labels, ARIA attributes, and keyboard focus
  behavior remain intact; focus treatment is more visible against the darker
  materials.
- Added a reduced-transparency path through `prefers-reduced-transparency` and
  `[data-reduced-transparency="true"]`.
- Added reduced-motion overrides for transitions, active transforms, and
  decorative grain.
- Blur is limited to chrome and floating surfaces; editor and long-form content
  avoid large repaint-heavy blur regions.

## Evidence

### Validation

| Check | Result | Notes |
| --- | --- | --- |
| `pnpm --filter @workspace/cosmic-agent run typecheck` | PASS | TypeScript completed with no errors. |
| `PORT=23391 BASE_PATH=/ pnpm --filter @workspace/cosmic-agent run build` | PASS | Vite build completed. Existing tooltip sourcemap and chunk-size warnings remain non-blocking. |
| `git diff --check` | PASS | No whitespace errors. |
| Cosmic Agent workflow restart | PASS | The managed web workflow restarted and served successfully. |
| Browser-authenticated visual capture | PASS | Workspace, mobile workspace, Control Center, and file explorer captured from the running app. |
| `pnpm --filter @workspace/cosmic-agent run test:control-center-smoke` | PASS | Authenticated Control Center layering, close/restore, and content checks passed. |
| `pnpm --filter @workspace/cosmic-agent run test:file-explorer-smoke` | PASS | Authenticated file explorer CRUD, traversal, and responsive checks passed. |
| `pnpm --filter @workspace/cosmic-agent run test:file-explorer-visual-smoke` | PASS | Syntax highlighting and empty/search/editor/mobile visual checks passed. |
| `pnpm --filter @workspace/cosmic-agent run test:chat-refresh-smoke` | PASS | Registration, send, browser load, refresh, and assistant restoration passed. |

### Before/after screenshots

Matching public entry screenshots:

- Before: `screenshots/ios27-before-desktop.jpg` — 1440 × 1000
- After: `screenshots/ios27-after-auth-desktop.jpg` — 1440 × 1000
- Before: `screenshots/ios27-before-mobile.jpg` — 390 × 844
- After: `screenshots/ios27-after-auth-mobile.jpg` — 390 × 844

Authenticated product screenshots:

- `screenshots/ios27-after-workspace-desktop.jpg` — 1440 × 1000
- `screenshots/ios27-after-workspace-mobile.jpg` — 390 × 844
- `screenshots/ios27-after-control-center-mobile.jpg` — 390 × 844
- `screenshots/ios27-after-file-explorer-mobile.jpg` — 390 × 844

The authenticated captures show a meaningful change in material hierarchy,
sidebar/navigation, chat/composer controls, Control Center, and file explorer.
The public before/after pair shows the palette, edge, typography, and surface
transformation without requiring credentials.

## Not changed

- No backend routes, providers, persistence, authentication, or runtime logic.
- No Git commit or push operations.
- No new dependency, Tailwind migration, shadcn adoption, editor replacement,
  animation library, or icon library.
- No unsupported performance claim; no Lighthouse or device benchmark was run.

## Remaining limitations

- Full agent/Ruflo execution flows were not triggered during visual capture.
- Existing production bundle warnings remain and are unrelated to this visual
  transformation.