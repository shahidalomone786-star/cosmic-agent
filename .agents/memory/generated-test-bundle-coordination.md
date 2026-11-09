---
name: Generated test bundle coordination
description: The API package's Node tests import generated files from test-dist and must build those entrypoints together.
---

Test commands that import generated JavaScript from `test-dist` must build every required entrypoint in the same runner. Do not run bundle-producing test scripts concurrently when they share and clean that directory.

**Why:** Separate Phase 5 and Phase 6 focused commands can race over a shared generated-test directory, while the legacy aggregate runner may not build every imported entrypoint.

**How to apply:** Keep a dedicated sequential Ruflo aggregate command, and include any new generated test entrypoint in its build step before invoking Node's test runner.

Shared JSX modules imported by a bundle command that omits `--jsx=automatic` also need a default React binding, even when the Vite app itself uses the automatic JSX runtime.

**Why:** The Ruflo panel bundle initially rendered the shared foundation with `React is not defined`; Vite typecheck and the automatic-runtime foundation test did not catch that packaging path.

**How to apply:** When a shared component is consumed by classic JSX/esbuild test bundles, retain `import React` in that module and run the bundle-specific renderer test.