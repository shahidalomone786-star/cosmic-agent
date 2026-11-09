---
name: Ruflo informational boundary
description: Durable rule for handling repository questions that request evidence without code changes.
---

Read-only repository questions must be classified separately from creation and modification tasks, and the server runtime must own that boundary. Informational sessions may inspect and read bounded evidence, then complete with findings and no proposal. They should use a deterministic inspection path when no AI provider is available.

**Why:** A read-first planner that only has a proposal-ready terminal state can turn an unrelated repository question into stale-looking change scope even when sessions and caches are correctly isolated. Provider availability must not block a read-only answer that can be grounded by server-owned inspection.

**How to apply:** Keep informational completion authoritative in the runtime and route state; do not rely only on the model prompt or UI to prevent proposal generation. Use bounded inspection tools and an explicit no-GitHub notice when only local workspace evidence exists. Preserve explicit empty-workspace failure for modification tasks and valid empty-workspace creation behavior.