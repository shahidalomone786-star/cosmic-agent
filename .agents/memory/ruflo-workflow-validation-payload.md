---
name: Ruflo workflow validation payload
description: Ruflo post-approval workflow responses expose validation status and summary, not individual check records.
---

Treat Ruflo workflow validation as a status-and-summary payload at the client boundary; individual checks may be absent even when server-side validation ran.

**Why:** The workflow deliberately projects validator results to a smaller public shape, while normal proposal execution can return detailed checks. Assuming one shared shape caused approval-stage rendering to call `.map()` on an omitted field.

**How to apply:** Normalize validation before rendering, show the real status and summary, and label absent check details without changing server validation or approval authority.