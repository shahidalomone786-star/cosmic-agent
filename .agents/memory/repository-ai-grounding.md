---
name: Repository AI grounding
description: Repository answers must fail closed when source retrieval is unavailable.
---

Repository-aware AI must receive indexed metadata and source excerpts, and must explicitly say when repository evidence cannot be retrieved rather than infer framework, auth, or architecture details. Local evidence is only sufficient when it contains readable content for every explicitly requested path; proposal generation must use the same source boundary as the retrieved context.

**Why:** Public GitHub API rate limits can clear the in-memory index between workflow restarts; silently dropping context caused the model to invent an architecture. A non-empty local workspace can still be insufficient for a requested file, and mixing local context with GitHub proposal reads can produce false file-not-found failures.

**How to apply:** Preserve the explicit grounding instruction and unavailable-evidence fallback whenever repository context retrieval changes. Track context origin through the run, fall back to GitHub when explicit local coverage is incomplete, and keep proposal/apply reads on that origin.

For live Ruflo sessions, the first bounded repository/workspace inspection is server-owned and must run before provider-guided next-action decisions. Proposal generation is provider-guided but its requested output must be capped by the remaining session budget.

**Why:** A provider outage or oversized model response otherwise leaves a truthful session stuck before inspection or fails only after an unbounded proposal response has been recorded.

**How to apply:** Keep inspection deterministic, preserve the real provider error when later planning/proposal work fails, and pass the remaining bounded output budget to proposal requests.