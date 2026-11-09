---
name: Part 3 live verification boundary
description: Final server-boundary verification must separate lower repository reads, Ruflo dispatch, provider readiness, and restart continuity.
---

Provider inventory is restart-sensitive in this environment: a pre-restart probe reported no usable Gemini keys, while the freshly restarted managed API reported nine usable keys. Always record the post-restart inventory as the final runtime state and preserve the discrepancy as evidence.

**Why:** A public repository connect/overview can succeed while the Ruflo session still fails with `empty_context` before a specialized Git Intelligence execution is dispatched. Lower-layer success is not specialized-agent certification.

**How to apply:** For future live verification, probe provider readiness after restarting the managed API, then verify each specialized role through its actual Ruflo session/job path. Keep roles that never dispatch or lack a browser driver as unverified or externally blocked.