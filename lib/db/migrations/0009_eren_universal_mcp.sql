-- 0009_eren_universal_mcp.sql
-- Eren Phase 6A: Universal MCP Ecosystem tables

CREATE TABLE IF NOT EXISTS eren_mcp_servers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  publisher TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Productivity',
  trust_tier TEXT NOT NULL DEFAULT 'community',
  source_kind TEXT NOT NULL DEFAULT 'curated',
  transport TEXT NOT NULL DEFAULT 'streamable_http',
  endpoint_url TEXT,
  command TEXT,
  command_args JSONB NOT NULL DEFAULT '[]'::jsonb,
  auth_mode TEXT NOT NULL DEFAULT 'none',
  oauth_connected BOOLEAN NOT NULL DEFAULT FALSE,
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  encrypted_auth_payload TEXT,
  auth_nonce TEXT,
  auth_tag TEXT,
  auth_key_version INTEGER,
  status TEXT NOT NULL DEFAULT 'disconnected',
  health_status TEXT NOT NULL DEFAULT 'unknown',
  server_version TEXT,
  protocol_version TEXT,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  schema_hash TEXT,
  last_health_check_at TIMESTAMPTZ,
  last_connected_at TIMESTAMPTZ,
  last_error TEXT,
  latency_ms INTEGER,
  is_custom BOOLEAN NOT NULL DEFAULT FALSE,
  user_consented BOOLEAN NOT NULL DEFAULT FALSE,
  consented_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS eren_mcp_servers_user_slug_unique
  ON eren_mcp_servers (user_id, slug);

CREATE INDEX IF NOT EXISTS eren_mcp_servers_user_status_idx
  ON eren_mcp_servers (user_id, status, updated_at);

CREATE TABLE IF NOT EXISTS eren_mcp_tools (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES eren_mcp_servers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  input_schema JSONB NOT NULL DEFAULT '{}'::jsonb,
  schema_hash TEXT NOT NULL,
  annotations JSONB NOT NULL DEFAULT '{}'::jsonb,
  risk_tier TEXT NOT NULL DEFAULT 'medium',
  required_permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  requires_consent BOOLEAN NOT NULL DEFAULT TRUE,
  user_approved BOOLEAN NOT NULL DEFAULT FALSE,
  approved_schema_hash TEXT,
  approved_at TIMESTAMPTZ,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_called_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS eren_mcp_tools_server_tool_unique
  ON eren_mcp_tools (server_id, tool_name);

CREATE INDEX IF NOT EXISTS eren_mcp_tools_user_cap_idx
  ON eren_mcp_tools (user_id, capability_id);

CREATE TABLE IF NOT EXISTS eren_mcp_audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id TEXT REFERENCES eren_mcp_servers(id) ON DELETE SET NULL,
  server_slug TEXT,
  action TEXT NOT NULL,
  tool_name TEXT,
  capability_id TEXT,
  risk_tier TEXT,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  error TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS eren_mcp_audit_logs_user_created_idx
  ON eren_mcp_audit_logs (user_id, created_at);

CREATE INDEX IF NOT EXISTS eren_mcp_audit_logs_server_created_idx
  ON eren_mcp_audit_logs (server_id, created_at);
