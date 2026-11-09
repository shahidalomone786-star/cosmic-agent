---
name: Ruflo terminal state synchronization
description: Runtime failures must be copied into the route-owned session entry before public snapshots are serialized.
---

The bounded Ruflo runtime owns terminal session status, but the route owns the public workflow phase and recovery display. Every completed runtime, including planner, tool, empty-context, and deadline failures, must synchronize the runtime session, route error, failed phase, manager agent, and an honest workflow message before publishing the terminal snapshot.

**Why:** A session error stored only on the runtime object leaves route state in `inspecting`, so the UI can show an active Wave 1 after execution has already failed.

**How to apply:** Keep runtime completion synchronization in one route helper and make public serialization fall back to the runtime error as a second line of defense. Provider work that outlives the bounded promise must not mutate the final route state.