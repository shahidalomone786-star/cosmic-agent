---
name: Provider availability preflight
description: Verify live model reachability before expensive authenticated multi-mode visual runs.
---

Treat selectable model catalog entries as discovery, not a runtime availability guarantee. Before an authenticated multi-mode UI run, send a short real-model request and require actual model-authored output. If the app reports an availability/provider error, stop provider-backed screenshot claims and report the blocker; never substitute fixture narration as live evidence.

**Why:** A model can appear in the UI while the running API process cannot reach its provider.

**How to apply:** Use the authenticated browser helper for a short real Chat probe before mode screenshots. Continue only after model-authored text arrives; keep fixture tests as component coverage, not live-run evidence.
