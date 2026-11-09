---
name: Ruflo inspection scope handoff
description: The bounded path set must stay aligned across inspection, proposal review, and pre-approval validation.
---

The initial planner scope must include only successfully read files, not every discovered filename. Bounded initial inspection should follow project-local references so the planner has relevant source content before choosing targets. The bounded proposal scope must then be the union of those initial reads and every path returned by later bounded evidence reads or searches. Keep the same derived scope for Reviewer and pre-approval Validator.

**Why:** A planner that sees a discovered filename without its contents may choose a valid target outside the initial scope, while treating all discovered files as inspected would permit blind edits. Later reads can expand evidence without expanding authority to untouched files.

**How to apply:** Follow bounded local source references during inspection, admit only successful reads to the initial scope, normalize equivalent paths without accepting traversal, and derive one canonical scope for every proposal-time safety gate. Retain regressions for linked-file reads, later-read files, and rejection of uninspected targets.