---
name: Ruflo proposal response guardrails
description: Provider response shapes observed during local proposal generation and the safe parser boundary.
---

The local proposal boundary must treat provider output as untrusted: Gemini can return a truncated prose fragment beginning with an ellipsis and markdown fence, or a syntactically valid JSON object with no usable file operations. JSON extraction may recover only complete JSON values; schema and file-operation validation must still reject empty or unsupported proposals.

**Why:** Live Ruflo runs produced both malformed prose and structurally unusable JSON. Fabricating file operations or treating a partial response as a proposal would cross the approval boundary and risk applying unintended changes.

**How to apply:** Keep raw diagnostics bounded and failure-only, preserve the provider/model context, and distinguish parse failures from no-usable-operation failures in user-visible runtime state.