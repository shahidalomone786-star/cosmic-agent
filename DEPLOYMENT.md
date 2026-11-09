# Cosmic Agent — Pix Studio Production Deployment Architecture

## 1. Reproducible Provisioning (`code-server v4.99.0`)
- **Pinned Release:** `coder/code-server` tag `v4.99.0` (commit `53722c536197276005f68a7fb174d9ab15afc63b`, Code `1.99.0`).
- **SHA-256 Checksum Verification:** `09011646c28a81fbc53a70074fe31a7986baea70b3d7ed0ab7ee12f6b03bfd17`.
- **Provisioning Command:** `npm run provision:pix-studio` (`node scripts/provision-pix-studio.mjs`).
- **Target Path:** `<repoRoot>/.vendor/pix-studio-runtime` and `<repoRoot>/.vendor/pix-studio-fork` (ignored by Git via `.gitignore`, automatically provisioned during `npm run build` and inside the `Dockerfile`).
- **License & Attribution:** Upstream MIT `LICENSE` and `ThirdPartyNotices.txt` are preserved in both `.vendor/pix-studio-runtime` and `.vendor/pix-studio-fork`.

## 2. OS-Level Terminal & Debugger Sandbox
- All workspace terminal commands (`/api/pix-studio/:projectId/terminal/exec`), interactive debug sessions (`/api/pix-studio/:projectId/debug/*`), and `code-server` runtime processes execute inside a Linux namespace + `chroot` + `setpriv` + `prlimit` sandbox (`artifacts/api-server/src/pix-studio/workspace-sandbox.ts`).
- **Isolation guarantees:**
  - Dedicated mount namespace (`unshare --mount --pid --ipc --uts --fork` + `--net` by default) with a read-only bind-mounted system root (`/usr`, `/bin`, `/lib`, `/lib64`) and read-write access strictly to the single user/project workspace directory (`{COSMIC_WORKSPACE_ROOT}/{userId}/{projectId}`).
  - Complete masking of `/app/applet`, sibling user/project workspaces, database files, and host `/proc`.
  - Complete capability drop via `setpriv --no-new-privs --inh-caps=-all --bounding-set=-all --ambient-caps=-all` (`CapEff=0`, `CapPrm=0`, `CapBnd=0`, `NoNewPrivs=1`).
  - Resource limits via `prlimit` (`--nofile=256`, `--fsize=52428800`, `--cpu=15`) and V8 heap limits (`--max-old-space-size=256`).
  - **Fail-Closed Guarantee:** If Linux namespace isolation is unavailable on the host kernel, execution fails closed (`503 sandbox_unavailable`) and never falls back to unsandboxed host execution.

## 3. Durable Workspace Persistence & Cloud Run Architecture
- **Database-Backed Workspace Mirror:** Every file write, rename, copy, or delete in `local-workspace.ts` and `pix-studio-service.ts` is atomically written to disk and mirrored to the `workspace_files` table in PostgreSQL (`DATABASE_URL`) or the durable local store (`COSMIC_DATA_DIR/cosmic-durable-db.json`).
- **Cold-Start & Restart Recovery:** When `ensureWorkspace(userId, projectId)` runs after a container restart or scale-to-zero wake-up, any files stored in `workspace_files` that are missing from the local disk directory are automatically restored before the agent or IDE accesses the workspace.
- **Cloud Run & Stateful Sidecar Notes:**
  - For Google Cloud Run deployments, set `DATABASE_URL` to Cloud SQL (PostgreSQL), `SESSION_SECRET` to a 32+ byte secret in Secret Manager, and use the `gen2` execution environment (`--execution-environment=gen2`) which provides full Linux syscall/namespace support for the `unshare` sandbox.
  - Because `code-server` and interactive debug sessions maintain long-lived WebSocket connections, configure Cloud Run request timeout to `3600s` (`--timeout=3600`) and session affinity (`--session-affinity`).
