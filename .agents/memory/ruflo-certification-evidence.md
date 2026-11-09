---
name: Ruflo certification evidence
description: Evidence rules for the machine-readable Ruflo certification matrix
---

Enabled-tool certification requires a server-owned completed execution, correlated session/agent/execution identity, and a matching durable audit row confirmed after the sink resolves. Registry metadata, implementation labels, and unit tests remain separate evidence classes.

**Why:** The tool registry contains adapted and metadata-derived capabilities, so registration or static tests can overstate readiness. The certification report must fail closed instead of turning inferred parity into a live claim.

**How to apply:** Keep disabled capabilities explicitly INTENTIONALLY_DISABLED, classify failed or externally blocked executions separately, and report specialized-agent, swarm, and checkpoint tests as in-process evidence unless they have their own live server-boundary records.