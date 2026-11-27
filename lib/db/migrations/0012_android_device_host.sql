-- Android Device Host, Pairing Codes, Devices, and Observations

CREATE TABLE IF NOT EXISTS android_pairing_codes (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  host_name_hint text,
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  claimed_host_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS android_pairing_codes_hash_unique
  ON android_pairing_codes (code_hash);

CREATE INDEX IF NOT EXISTS android_pairing_codes_user_idx
  ON android_pairing_codes (user_id, expires_at);

CREATE TABLE IF NOT EXISTS android_device_hosts (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_name text NOT NULL,
  platform text NOT NULL DEFAULT 'linux',
  host_version text NOT NULL DEFAULT '1.0.0',
  adb_version text,
  adb_path text,
  token_hash text NOT NULL,
  status text NOT NULL DEFAULT 'disconnected',
  last_heartbeat_at timestamptz,
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  paired_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS android_device_hosts_user_status_idx
  ON android_device_hosts (user_id, status);

CREATE TABLE IF NOT EXISTS android_devices (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id text NOT NULL REFERENCES android_device_hosts(id) ON DELETE CASCADE,
  serial text NOT NULL,
  transport_id text,
  transport text NOT NULL DEFAULT 'usb',
  model text NOT NULL DEFAULT 'Android Device',
  manufacturer text,
  android_version text,
  sdk_int integer,
  connection_state text NOT NULL DEFAULT 'offline',
  helper_installed boolean NOT NULL DEFAULT false,
  helper_enabled boolean NOT NULL DEFAULT false,
  helper_version_code integer,
  helper_protocol_version integer,
  active_backend text NOT NULL DEFAULT 'unavailable',
  screen_width integer NOT NULL DEFAULT 1080,
  screen_height integer NOT NULL DEFAULT 2400,
  foreground_package text,
  foreground_activity text,
  selected_for_user boolean NOT NULL DEFAULT false,
  last_heartbeat_at timestamptz,
  last_observation_at timestamptz,
  diagnostics jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS android_devices_host_serial_unique
  ON android_devices (host_id, serial);

CREATE INDEX IF NOT EXISTS android_devices_user_selected_idx
  ON android_devices (user_id, selected_for_user, connection_state);

CREATE TABLE IF NOT EXISTS android_observations (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES android_devices(id) ON DELETE CASCADE,
  host_id text NOT NULL REFERENCES android_device_hosts(id) ON DELETE CASCADE,
  task_id text,
  artifact_id text,
  backend text NOT NULL,
  screen_width integer NOT NULL,
  screen_height integer NOT NULL,
  foreground_package text,
  foreground_activity text,
  elements_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  sanitized_summary text NOT NULL DEFAULT '',
  screenshot_mime_type text NOT NULL DEFAULT 'image/png',
  screenshot_sha256 text NOT NULL,
  screenshot_byte_length integer NOT NULL,
  raw_data_base64 text NOT NULL,
  verification_status text NOT NULL DEFAULT 'REAL',
  captured_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS android_observations_device_captured_idx
  ON android_observations (device_id, captured_at);

CREATE INDEX IF NOT EXISTS android_observations_user_expires_idx
  ON android_observations (user_id, expires_at);
