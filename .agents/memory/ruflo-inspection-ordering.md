---
name: Ruflo inspection ordering
description: Runtime ordering rule for bounded repository and workspace inspection.
---

The first Ruflo repository or workspace inspection must remain deterministic, server-owned, and provider-independent. Provider-backed plan creation may begin only after the inspection result has been persisted into the session.

**Why:** A provider request or retry can consume the whole session runtime window before the system has established readable repository evidence, producing an intermittent runtime-limit failure at the safety boundary.

**How to apply:** Preserve this ordering when changing the Ruflo runtime loop. Keep the initial inspection bounded and fail closed; do not move model planning ahead of it or hide an inspection deadline behind provider retries.