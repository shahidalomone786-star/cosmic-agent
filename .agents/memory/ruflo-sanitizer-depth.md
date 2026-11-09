---
name: Ruflo sanitizer depth
description: Recursive live-event payload sanitization must advance depth across object boundaries.
---

Bounded recursive sanitizers must increment their depth when delegating nested objects; otherwise the depth guard is ineffective for object-only nesting and a live snapshot can overflow the call stack.

**Why:** The Ruflo session-start snapshot exposed this because nested objects repeatedly re-entered the sanitizer at the same depth, causing a real `Maximum call stack size exceeded` before the planner ran.

**How to apply:** Keep the recursion guard at every object/array boundary and add a nested-object regression test whenever the sanitizer changes.