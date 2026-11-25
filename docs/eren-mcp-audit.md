# Eren Phase 6A — Repository & Existing MCP Audit

Audit date: 2026-11-23  
Scope: Complete monorepo inspection across manifests, lockfiles, backend services (`artifacts/api-server`), database schemas & migrations (`lib/db`), shared contracts (`lib/api-zod`), frontend UI (`artifacts/cosmic-agent`), and automated test suites before implementing Eren Phase 6A.

---

## 1. Executive Summary

1. **Existing MCP Support (Ruflo-Scoped Only)**:
   - An existing, working custom JSON-RPC MCP client & manager exists under `artifacts/api-server/src/ruflo/` (`ruflo-mcp-client.ts`, `ruflo-mcp-manager.ts`) with HTTP routes mounted under `/api/ruflo/mcp/*` in `artifacts/api-server/src/routes/ruflo.ts`.
   - **Gap**: That implementation uses custom JSON-RPC framing (not `@modelcontextprotocol/sdk`), has no database persistence or per-user OAuth token encryption, no resources/prompts support, no Marketplace UI, and is **not connected to Eren** (`artifacts/api-server/src/eren/`), the Universal Capability Registry, or the Phase 4 Workflow Engine.
   - **Non-Duplication Decision**: Preserve `ruflo-mcp-client.ts`, `ruflo-mcp-manager.ts`, and `/api/ruflo/mcp/*` untouched for backward compatibility with Ruflo & `test:ruflo-mcp`. Build Eren's **Universal MCP Gateway** cleanly under `artifacts/api-server/src/eren/mcp/` using the official `@modelcontextprotocol/sdk`.

2. **MCP SDK Compatibility**:
   - Host runtime: **Node.js `v22.23.5`**, **npm `10.9.9`**, **TypeScript `~5.9.3`**, **`zod` `3.25.76`**.
   - Before Phase 6A, `@modelcontextprotocol/sdk` was **not installed** in `/package.json` or any workspace manifest.
   - Checked `@modelcontextprotocol/sdk@1.32.2` (`engines.node: ">=18"`, `peerDependencies.zod: "^3.25 || ^4.0"`): fully compatible and installed cleanly via workspace root `/package.json`.

3. **Existing Infrastructure Ready for Reuse**:
   - Eren agent runtime & loop (`eren-service.ts`, 4,248 lines), native tools (`eren-tools.ts`, `eren-tools-7b.ts`), Titan sub-agents (`eren-titans.ts`), Phase 5 Personal Memory (`eren/memory/*`), Cloud Browser (`eren/browser/*`, 14 modules), Phase 4 Workflow DAG Engine (`eren/workflows/*`), Model Router (`eren/model-router.ts`), Action Safety & SHA-256 parameter-bound approvals (`eren/workflows/action-safety.ts`), KeyVault AES-256-GCM crypto (`keys/key-vault-crypto.ts`), SSRF guards (`mobile-autonomy/ssrf-guard.ts` & `eren-web.ts`), and Mobile Autonomy Web Bridge (`mobile-autonomy/*` + `artifacts/cosmic-agent/src/lib/android-web-bridge.ts`).

---

## 2. Detailed Subsystem Inventory & Classification

Classification rubric:
- **REAL**: Confirmed implemented in source code and exercised/executable in runtime.
- **FIXTURE**: Implemented only as test fixture, simulated double, or local dev fallback.
- **NOT VERIFIED**: Requires external credentials, live third-party services, or provisioned PostgreSQL absent in container.

### 2.1 Existing MCP Implementations & SDK Dependencies
| Component | Location | Status | Notes |
| --- | --- | --- | --- |
| Ruflo custom MCP JSON-RPC client | `artifacts/api-server/src/ruflo/ruflo-mcp-client.ts` | **REAL** | Custom stdio (`spawn(..., { shell: false })`) and Streamable HTTP (`fetch`, blocks SSE `text/event-stream`). Redacts secret patterns. Isolated to Ruflo mode. |
| Ruflo MCP Manager & allowlists | `artifacts/api-server/src/ruflo/ruflo-mcp-manager.ts` | **REAL** | In-memory server registry, command/host/server-name allowlists, per-session call caps, JSON schema validation, approval tracking. |
| Ruflo MCP Express endpoints | `artifacts/api-server/src/routes/ruflo.ts` | **REAL** | Endpoints for `/ruflo/mcp/servers`, `/discover`, `/enable`, `/tools/:toolId/approve`, `/execute`. |
| Ruflo MCP test suite | `artifacts/api-server/test/ruflo-mcp.test.mjs` | **FIXTURE / REAL** | Validates allowlists, schema validation, and approvals using local/test connections. |
| Official `@modelcontextprotocol/sdk` | `/package.json` (`^1.32.2`) | **REAL** | Installed during Phase 6A audit after verifying Node 22 & Zod 3.25.76 compatibility. Exports `Client`, `StreamableHTTPClientTransport`, `McpServer`, `StreamableHTTPServerTransport`. |
| Eren Universal MCP Gateway | `artifacts/api-server/src/eren/mcp/` | **ABSENT (Target of Phase 6A)** | Will implement official SDK transport, DB persistence, KeyVault OAuth encryption, health checks, resources/prompts, untrusted output isolation. |
| MCP Marketplace UI (`/mcp-store`) | `artifacts/cosmic-agent/src/pages/` | **ABSENT (Target of Phase 6A)** | No dedicated UI exists yet for browsing, connecting, approving, and revoking MCP servers. |

### 2.2 Native Eren Tools
| Area | Location | Tools Confirmed | Status |
| --- | --- | --- | --- |
| Workspace & Files | `artifacts/api-server/src/eren/eren-tools.ts`, `eren-tools-7b.ts` | `list_files`, `read_file`, `search_files`, `edit_file`, `multi_edit`, `write_file`, `delete_file`, `rename_file`, `code_outline`, `find_references` | **REAL** |
| Verification & Shell | `eren-tools.ts`, `eren-tools-7b.ts`, `eren-terminal.ts` | `run_check`, `get_diagnostics`, `review_changes`, `git_inspect`, plus shell-mode-gated `run_command`, `start_process`, `read_process_logs`, `stop_process` | **REAL** |
| Preview, QA & Visual Foundry | `eren-tools.ts`, `eren-visual-qa.ts`, `eren-functional-qa.ts`, `visual-foundry/` | `update_plan`, `update_project_notes`, `preview_check`, `preview_interact`, `preview_screenshot`, `run_visual_qa`, `run_functional_qa`, `search_visual_assets`, `get_visual_asset`, `list_attached_assets`, `plan_visual_install`, `apply_visual_install`, `get_design_dna`, `establish_design_dna` | **REAL** |
| Web, Downloads & Env/DB | `eren-web.ts`, `eren-env.ts`, `eren-db.ts` | `web_fetch`, `web_search`, `download_file`, `set_env`, `db_execute`, `db_inspect` | **REAL** |
| Delegation & HITL | `eren-titans.ts`, `eren-tools-7b.ts` | `summon_titan` (Attack, Armored, Colossal), `ask_user` | **REAL** |
| Autonomy, Browser & Workflows | `eren-tools.ts`, `mobile-autonomy/`, `eren/workflows/` | `mobile_autonomy_task`, `cloud_browser` | **REAL** |
| Personal Memory (Phase 5) | `eren/memory/*` | `search_memory`, `save_memory`, `update_memory`, `delete_memory`, `get_project_context`, `update_project_context`, `get_memory_preferences` | **REAL** |

### 2.3 Official API Integrations & OAuth Connections
| Integration | Location | Capabilities & Safeguards | Status |
| --- | --- | --- | --- |
| Instagram Graph API (Professional) | `artifacts/api-server/src/mobile-autonomy/official-integrations.ts` | Business/Creator account verification, media publish, insights read; explicitly rejects Personal accounts and hands off to `HUMAN_HANDOFF`. Encrypted per-user tokens in `mobile_autonomy_integrations`. | **REAL (code) / NOT VERIFIED (live Meta creds absent in container)** |
| Google Workspace OAuth Adapter | `official-integrations.ts`, `eren/workflows/web-capabilities.ts` | Scoped Drive, Docs, Sheets, Calendar, Gmail actions (`docs_create`, `sheets_append`, `drive_organize`, `calendar_prepare_event`, `gmail_send`, etc.) using per-user encrypted bearer tokens. | **REAL (code) / NOT VERIFIED (live Google OAuth creds absent)** |
| Official Signed Webhook | `official-integrations.ts` | HMAC-SHA256 signed HTTPS dispatch gated by SSRF public IP/DNS check + explicit approval. | **REAL** |
| Encryption Vault (`key-vault-crypto.ts`) | `artifacts/api-server/src/keys/key-vault-crypto.ts` | HKDF-SHA256 owner-derived subkeys + AES-256-GCM with AAD; fails closed in production if `KEY_VAULT_MASTER_KEY` is missing. | **REAL** |

*Note*: `lib/integrations/` is listed in root `/package.json` workspaces, but no files currently reside in `lib/integrations/`; all active third-party official adapters are implemented in `artifacts/api-server/src/mobile-autonomy/official-integrations.ts`.

### 2.4 Cloud Browser Capabilities
| Module | Location | Capabilities | Status |
| --- | --- | --- | --- |
| Playwright Session & Tab Runtime | `artifacts/api-server/src/eren/browser/` (14 files) + `eren-browser.ts` | Launches isolated headless Chromium (`playwright-core` + container Chromium binary), manages persistent tabs/sessions, `navigate`, `observe`, `click`, `type`, `fill`, `fill_form`, `select`, `press`, `submit`, `scroll`, `wait`, `screenshot`. | **REAL** |
| DOM + Visual Grounding & Recovery | `browser-dom-intelligence.ts`, `browser-visual-grounding.ts`, `browser-recovery.ts` | Deterministic DOM scoring (`dom_only` default, `adaptive` escalation to screenshot + Vision only on ambiguous/stalled DOM), selector fallback recovery. | **REAL** |
| Policy, CAPTCHA/MFA Guard & Verification | `browser-policy.ts`, `browser-verification.ts` | Enforces SSRF policy, blocks CAPTCHA/MFA/paywall bypasses (returns `waiting_for_user` handoff), verifies DOM/URL postconditions before claiming step success. | **REAL** |

### 2.5 Mobile Web Bridge & Autonomy Capabilities
| Component | Location | Capabilities & Boundaries | Status |
| --- | --- | --- | --- |
| Typed Capability Registry | `artifacts/api-server/src/mobile-autonomy/capability-registry.ts` | 16 typed capabilities across `CLOUD_BROWSER`, `OFFICIAL_API`, `ANDROID_WEB_BRIDGE`, `HUMAN_HANDOFF`. Explicitly lists 5 blocked native Android capabilities (`android_screen_capture`, `android.background_app_control`, `android.arbitrary_input_injection`, `android.notification_sms_call_interception`, `android.accessibility_or_root`). | **REAL** |
| Android Web Bridge Client | `artifacts/cosmic-agent/src/lib/android-web-bridge.ts` | User-gesture HTTPS / allowlisted `intent://` / `mailto:` link launcher, PWA Web Share Target ingestion, browser Notification push subscription, safe image upload for OCR. No APK/native wrapper. | **REAL** |
| Durable Task Engine | `artifacts/api-server/src/mobile-autonomy/service.ts` | DB-backed state machine (`CREATED` -> `PLANNING` -> `RUNNING` -> `WAITING_FOR_USER` / `WAITING_FOR_APPROVAL` -> `COMPLETED`/`FAILED`), checkpoints, journal idempotency, worker leases. | **REAL (mock/durable-local DB verified; live PostgreSQL NOT VERIFIED without `DATABASE_URL`)** |

### 2.6 Model Routing & Token Budgets
| Component | Location | Behavior | Status |
| --- | --- | --- | --- |
| Eren Model Router | `artifacts/api-server/src/eren/model-router.ts` | Routes across `gemma` (`gemma-4-31b-it` text summarization/extraction/classification/structured analysis), `flash_lite` (routine planning/tool orchestration), `vision` (`gemini-3-flash` screenshots/visual grounding), and `advanced` (high-stakes planning/complex recovery). | **REAL** |
| Capability Enforcement | `checkModelCapabilityRequirements()` in `model-router.ts` | Blocks sending images or interactive browser tasks to non-vision / text-first models (`ModelCapabilityError`) and escalates cleanly upward without silent downgrade. | **REAL** |
| Cost & Token Budgets | `mobile_autonomy_model_decisions` + `DEFAULT_AUTONOMY_RESOURCE_BUDGETS` | Tracks `inputTokens`, `outputTokens`, `cachedTokens`, `estimatedCostMicroUsd`, vision/screenshot caps, and wall-clock deadlines. | **REAL** |

### 2.7 Security, Governance & Approval Infrastructure
| Component | Location | Guarantees | Status |
| --- | --- | --- | --- |
| Action Safety & Parameter-Bound Approvals | `artifacts/api-server/src/eren/workflows/action-safety.ts` | Canonicalizes params + SHA-256 `paramsHash` in `eren_action_approvals`; invalidates approval if params change after consent; Titan workers cannot bypass high-risk approvals. | **REAL** |
| SSRF & Public Network Guards | `mobile-autonomy/ssrf-guard.ts`, `eren-web.ts` (`performPublicHttpsRequest`) | Blocks localhost/RFC1918/CGNAT/link-local/cloud metadata (`169.254.169.254`) + private IPv6, pins DNS addresses to resist rebinding, validates redirect hops (`eren-web.ts`). *Finding*: `mobile-autonomy/ssrf-guard.ts` validates initial URL & DNS; Phase 6A MCP HTTP transport must additionally validate redirect chains (`redirect: "manual"` / per-hop validation) so redirects cannot pivot onto internal endpoints. | **REAL** |
| Workspace & Rate Governance | `ruflo/phase13-governance.ts` | `enforceUserRateLimit`, workspace RBAC (`canReadWorkspace`, `canWriteWorkspace`), `recordGovernanceAudit`. | **REAL** |
| Rule 0 Conversational Guardrail | `eren-service.ts` (`isSimpleConversationalPrompt`) | Prevents workspace tool loading or project scaffolding on greetings (`"Hlo"`, `"Hi"`) and exploratory statements (`"I have an idea..."`). | **REAL** |

---

## 3. Database & Environment Notes
- Container environment has `DATABASE_URL` unset; `@workspace/db` (`lib/db/src/index.ts`) transparently falls back to its durable JSON mock (`isTemporaryDbFallback() === true`) for Drizzle queries in dev and in-memory tables in `--test` runs.
- Existing migrations span `lib/db/migrations/0001_user_api_keys.sql` through `0008_eren_personal_memory.sql`. Live execution of `0009_eren_universal_mcp.sql` against an external PostgreSQL server cannot be run inside this container (`NOT VERIFIED` until `DATABASE_URL` is configured).
- No Git repository (`.git`) is initialized in `/app/applet`.

---

## 4. Phase 6A Extension & Non-Duplication Plan
1. Keep Ruflo MCP (`/ruflo/mcp/*` & `src/ruflo/ruflo-mcp-*`) intact and separate so zero regressions occur in Ruflo suites.
2. Implement Eren Universal MCP under `artifacts/api-server/src/eren/mcp/` powered by official `@modelcontextprotocol/sdk@1.32.2`, backed by new Drizzle tables (`eren_mcp_servers`, `eren_mcp_tools`, `eren_mcp_audit_logs`) and KeyVault encryption.
3. Build a single **Universal Capability Registry** unifying native Eren tools, Cloud Browser, Official APIs, Android Web Bridge, Human Handoff, and permitted per-user MCP tools without colliding tool names.
4. Build the **Intent-to-Action Engine** (`artifacts/api-server/src/eren/intent/`) dispatching multi-step work into the existing Phase 4 Workflow DAG (`eren/workflows/`) rather than inventing a second task engine, extending `ExecutionChannel` cleanly with `"MCP"`.
5. Build `/mcp-store` UI and `/api/mcp-store/*` APIs for curated discovery, trust tiers, per-tool consent, OAuth/credential storage, health monitoring, audit logs, and immediate revocation.
