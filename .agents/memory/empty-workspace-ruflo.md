---
name: Ruflo empty workspace handling
description: Creation and modification tasks must diverge explicitly when inspection finds no files.
---

Treat an empty authenticated workspace as valid evidence only for a narrowly classified creation task; modification tasks must fail closed with an empty-context error.

**Why:** The planner's inspection-first contract can otherwise loop when no files are discovered, while allowing every empty workspace to proceed would let repair requests invent replacement code.

**How to apply:** Preserve an explicit empty-workspace state, let only creation tasks prepare a new-file proposal, and keep proposal application behind the existing approval boundary.