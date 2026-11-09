---
name: Ruflo planning deadline
description: Preventing sequential provider-backed planning calls from exhausting the Ruflo session parent deadline.
---

The first provider-backed plan and post-inspection decision should be one bounded provider operation when the planner supports that combined response. Keep the existing two-call fallback for custom planners that implement only the legacy interface.

**Why:** Two normal sequential model calls can each be healthy but still consume the 45-second parent runtime window before Ruflo reaches `proposal_ready`; increasing the global timeout would hide the avoidable duplicate work.

**How to apply:** Preserve the parent deadline, remaining-budget calculation, child cancellation, retry bounds, and approval boundaries. When changing planner response shapes, update the combined parsing and keep the decision server-enforced.