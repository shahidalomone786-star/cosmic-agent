---
name: Antigravity continuation contract
description: Required Google Interactions API fields when continuing an agent after a client-side function call
---

Google Interactions API continuation requests are new Interaction resources. `previous_interaction_id` carries history, but request-scoped identity and execution fields must be repeated: the active `agent` or `model`, `environment`, and the complete `tools` declaration, together with `input` containing the `function_result`.

**Why:** A continuation that included `function_result` and `previous_interaction_id` but omitted the active agent was rejected with `Provide a 'agent', or 'model' parameter`; after adding the agent, Google then required `environment`. The accepted live shape repeated all three fields.

**How to apply:** For Antigravity agent continuations, send `agent`, `environment: "remote"`, the built-in and project tool declarations, `input: [{ type: "function_result", name, call_id, result: [{ type: "text", text }] }]`, `previous_interaction_id`, and the existing background/store controls. Keep authorization and tool execution server-side.