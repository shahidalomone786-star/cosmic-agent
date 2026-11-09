---
name: Ruflo provider runtime availability
description: Live Ruflo execution requires configured provider values in the managed API process, not merely secret entries in the workspace.
---

The provider inventory is the authoritative preflight for live Ruflo work. If it reports every provider as `configured: false`, session creation must remain a truthful `no_compatible_model` failure; do not fabricate inspection, wave, lease, or Coder progress.

**Why:** Secret metadata can exist while the managed API process still receives empty provider values, making a live execution claim unsupported; even with configured keys, a live trace can terminate in provider-side 429/503 failures without indicating a Ruflo runtime-limit defect.

**How to apply:** Check `/api/ruflo/providers` after restarting the API and before attempting live Ruflo verification. Only proceed to live state-transition checks when at least one compatible provider reports configured and available, and classify the terminal result from provider failure categories and runtime events separately.

In this workspace, a managed API restart was required before the workflow loaded the existing Gemini secret entries; the first process reported zero configured keys, while the restarted process loaded the available key pool.

**Why:** Secret existence and the long-lived workflow environment can be out of sync, so a failed live trace with zero loaded keys is not evidence against the bridge implementation.

**How to apply:** When secret metadata exists but startup reports zero loaded keys, restart the managed API once before diagnosing provider dispatch or bridge behavior.

Antigravity's session deadline must bound each provider HTTP request as well as the loop between responses; otherwise a stalled request can outlive the session's wall-clock limit.

**Why:** A live premium trace remained in progress while the provider request itself was waiting, so a loop-level deadline check could not run.

**How to apply:** Carry the session deadline into every interaction request and use the remaining budget as the request timeout; retain the independent hard step ceiling.

Antigravity uses one absolute deadline across all provider-key attempts. Once a background interaction ID exists, do not restart the task on another key; cancel that interaction and surface a terminal failure instead.

**Why:** A live multi-file task retried after a long request and remained active past the client's wait, risking duplicate work without a usable proposal.

**How to apply:** Start the deadline before the key loop. Fail over only before an interaction ID is returned; after that, best-effort cancel the known interaction on failure and do not retry the full task.