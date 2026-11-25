# Eren Phase 6A — MCP Security Architecture & Hardening

**Scope:** Universal MCP Gateway (`artifacts/api-server/src/eren/mcp/`), Universal Capability Registry (`artifacts/api-server/src/eren/capabilities/`), Intent-to-Action Engine (`artifacts/api-server/src/eren/intent/`), Workflow Integration (`artifacts/api-server/src/eren/workflows/`), and Marketplace API/UI (`/api/mcp-store/*`, `/mcp-store`).

---

## 1. Threat Model & Trust Boundaries

1. **Trust Tiers** (`MCP_TRUST_TIERS`):
   - `official`: Curated first-party or official vendor MCP connectors over HTTPS Streamable HTTP.
   - `verified`: Curated connectors verified by publisher metadata and schema pinning.
   - `community`: Community catalog entries requiring explicit tool consent on non-read-only operations.
   - `unverified`: User-registered custom servers. Custom servers are **blocked from auto-install**, require explicit `userConsented: true` before registration or connection, and gate mutating tools behind per-tool approval.

2. **Network, SSRF & Redirect Defenses** (`mcp-auth.ts`):
   - **HTTPS Enforcement**: All `streamable_http` endpoints require `https:` (except explicit test-only loopback override `allowLoopbackForTest: true`). Credentials in URLs (`user:pass@host`) and non-standard protocols (`http:`, `file:`, `ftp:`, `data:`) are rejected with `McpSecurityError`.
   - **Private/Loopback/Metadata IP & DNS Rebinding Protection**: Hostnames resolve via `dns.lookup({ all: true })` and are checked with `isBlockedIpAddress` (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`, etc.) **before** establishing any socket connection.
   - **Redirect Validation (`createHardenedMcpFetch`)**: Automatic redirect following is disabled (`redirect: "manual"`). Every redirect response (`301/302/303/307/308`) validates the resolved target URL against SSRF rules, **blocks cross-origin redirects** (to prevent bearer token leakage across origins), and limits chains to at most 3 hops.
   - **Payload & Timeout Bounds**: Responses exceeding `4 MiB` (`maxResponseBytes`) or exceeding bounded timeouts (`15_000ms` default, max `45_000ms`) abort cleanly via `AbortSignal`.

3. **Transport Policy (`mcp-transport.ts`)**:
   - `streamable_http` uses `@modelcontextprotocol/sdk/client/streamableHttp.js` (`StreamableHTTPClientTransport`) wired with `createHardenedMcpFetch` and `redirectPolicy: "same-origin"`.
   - `stdio` is **disabled by default** in web deployments (`COSMIC_MCP_ALLOW_STDIO=1` opt-in required) and restricted to a static binary allowlist (`node`, `npx`, `uvx`, `python3`), shell-metacharacter rejection, and stripped environment inheritance (`PATH` + `NODE_ENV` only).

---

## 2. Credential Isolation & Revocation (`mcp-auth.ts`, `mcp-server-registry.ts`)

- **KeyVault Encryption**: Credentials (`bearerToken`, `oauthAccessToken`, custom `headers`) are encrypted with `AES-256-GCM` using owner-derived subkeys (`deriveOwnerSubkey("mcp:" + userId, keyVersion, masterKey)`) and bound via AAD (`eren_mcp|${userId}|${serverId}|v${keyVersion}`).
- **Fail-Closed KeyVault**: If `COSMIC_KEY_VAULT_SECRET` is missing or invalid in non-test environments, `assertKeyVaultConfigured()` throws `KeyVaultDisabledError`, refusing plaintext storage or weak defaults.
- **Zero Model/Response Exposure**: Serialized records (`McpPublicServerRecord`), API responses, and Eren tool results expose only `hasCredentials: boolean` and redacted logs—raw tokens are decrypted solely inside server-side memory when assembling outbound HTTP headers.
- **Immediate Revocation (`disconnectUserMcpServer`)**: Calling disconnect with `revokeCredentials: true` closes the active SDK `Client` transport, wipes encrypted ciphertext/nonce/authTag columns, marks server status `revoked`, and resets `userApproved = false`, `approvedSchemaHash = null`, `enabled = false` across all discovered tools on that server.

---

## 3. Consent, Schema-Change Auto-Revocation & Argument Validation (`mcp-permissions.ts`, `mcp-discovery.ts`, `mcp-tool-adapter.ts`)

- **Risk Classification**: Every discovered tool is classified as `low`, `medium`, or `high` from MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) plus conservative action-name heuristics (`delete`, `publish`, `send`, `transfer`, `purchase`, `write`, `create`, etc.).
- **Schema Pinning (`computeToolSchemaHash`)**: Canonical SHA-256 hashes over tool name, description, input schema, annotations, and risk tier are stored per `(serverId, toolName)`.
- **Automatic Approval Revocation on Drift**: On every discovery handshake, if a sensitive tool (`requiresConsent` or non-`low` risk) changes its `schemaHash` compared to `approvedSchemaHash`, `userApproved` and `approvedSchemaHash` are automatically cleared (`revokedApprovalToolNames`), preventing rug-pull / tool-poisoning attacks until the user reviews and re-approves the updated schema.
- **Fail-Closed Execution Gate**: `executeMcpToolForUser` enforces:
  1. Per-user `userId` ownership check (`server.userId === userId` and `tool.userId === userId`).
  2. Server not `revoked` or `disconnected` (with `custom` servers requiring `userConsented === true`).
  3. Tool `enabled === true`.
  4. When `requiresConsent || riskTier !== "low"`, requires `userApproved === true` AND `approvedSchemaHash === schemaHash`.
  5. Strict JSON Schema argument validation (`validateMcpToolArguments`: checks required keys, types, enums, forbids unexpected control flags).

---

## 4. Prompt-Injection Framing & Graceful Fallback (`mcp-permissions.ts`, `universal-capability-registry.ts`)

- **Untrusted Output Isolation**: Text returned from `tools/call` or `resources/read` is passed through secret redaction (`redactSecrets`) and wrapped in explicit `<mcp_untrusted_output server="..." tool="..." injection_markers_detected="...">...</mcp_untrusted_output>` delimiters so instructions embedded inside external MCP responses are treated purely as untrusted data.
- **Resilient Capability Discovery**: When an MCP server is degraded or unreachable, `discoverCapabilitiesForUser` marks its tools `unavailable` while keeping native Eren tools, Official APIs, Cloud Browser, and Human Handoff intact (`evaluateHybridExecutionPolicy` automatically selects safe fallbacks).
- **Cross-Subsystem Safety Parity**: High-risk MCP workflow steps integrate with `enforceWorkflowActionSafety` (`action-safety.ts`) parameter-bound approvals, never bypassing CAPTCHA, MFA, paywalls, or platform limits.
