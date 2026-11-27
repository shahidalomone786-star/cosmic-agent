# Stage 0 Audit Report: `google/artemis` Selective Integration into Eren

- **Upstream Repository**: `https://github.com/google/artemis`
- **Pinned Upstream Commit SHA**: `351ca8422f7b5b54e80a9c1ce03a222e02415b6b`
- **Commit Message**: `fix: server status, CLI entrypoint, replay and test issues`
- **Audit Environment**: Node.js `v22.23.5`, npm `10.9.9`, Python `3.11.2`, Linux cloud container (`adb`: NOT_INSTALLED, `pytest`: NOT_INSTALLED, physical/emulator Android devices: NONE).

---

## 1. Repository Tree Inventory (Top-Level & Execution Modules)

Upstream `google/artemis` (`requires-python >= 3.12`) is organized across:

- `artemis/clients/`
  - `accessibility_client.py` — HTTP loopback client to on-device `ArtemisAccessibilityService` (`/ping`, `/snapshot`, `/dump`, `/dump_xml`, `/action`), 401 token re-push retry, stale tunnel reattach, `normalize_helper_elements`
  - `screen_client_factory.py` — Strategy selection between Helper client and `UIAutomator2` fallback
- `artemis/runtime/`
  - `helper_manager.py` — APK installation/upgrade, `am broadcast` token provisioning, `adb forward tcp:0 tcp:18888`, `transport_id` staleness detection, UiAutomation holder eviction (`com.wetest.uia2.Main` stopped, Appium preserved), provision file mutex
  - `device_lock.py` — Per-device execution locks & concurrency boundary
  - `adb_endpoint.py` — Serial/remote ADB command builder
- `artemis/drivers/android/`
  - `hierarchy.py` — `parse_ui_hierarchy` XML parser extracting text, `content-desc`, `resource-id`, `class`, `clickable`, `bounds`, and `center`
- `artemis/controllers/`
  - `unified_controller.py` — Composite controller bridging accessibility hierarchy, screenshot, input, and fallback drivers
- `artemis/mcp/`
  - `action_executor.py`, `action_manifest.py`, `action_types.py`, `actuators/adb.py` — Grounded device actuator contract (`click`, `double_tap`, `long_press`, `swipe`, `input_text`, `clear`, `back`, `home`, `app_launch`, `app_switch`, `click_sequence`, `find_element_at_coords`, `ensure_focus_at_coords`)
- `artemis/utils/`
  - `coordinates.py` — Normalized `[0..1000]` to pixel scaling and clamping
  - `element_hit_test.py` — `find_element_at_point` preferring smallest-area XML element over OCR fallback
  - `image_diff.py` — `check_ui_change` (status bar top 10% + nav bar bottom 5% crop, global change ratio + ROI local diff) and `wait_for_screen_stability`
- `artemis/core/diagnostics/`
  - `readiness.py`, `engine.py`, `schema.py`, `probes/` — Ordered readiness probes (`adb_keys_corrupted`, device checks, blocker vs degraded verdict)
- `packages/artemis-accessibility-helper/`
  - Java Android AccessibilityService + prebuilt APK (`ArtemisAccessibilityHelper.apk`, `helper_manifest.json`)
- `artemis/graph/`, `artemis/agents/`, `artemis/services/`, `apps/admin_console/`
  - Independent LangGraph agent runtime, FastAPI server, LLM router, memory/planner, and React admin console (ALL REJECTED per architectural rules).
- `third_party/mobile_use/`
  - Vendored upstream base from `minitap-ai/mobile-use` (`v3.6.3`, Apache-2.0, Minitap, Inc.).

---

## 2. Bundled Android Accessibility Helper Audit

Inspected `packages/artemis-accessibility-helper/` source & manifest:

- **Package**: `com.artemis.helper`
- **Version Code / Name**: `6` / `1.2.0`
- **APK Path (Upstream)**: `packages/artemis-accessibility-helper/ArtemisAccessibilityHelper.apk`
- **Verified APK SHA-256**: `133e373fe03615c251cd74b03a222e02415b61969`
- **Built At**: `2026-09-10T23:13:11+00:00`
- **Protocol**: Loopback TCP `127.0.0.1:18888` forwarded per-device via `adb forward tcp:0 tcp:18888`.
- **Authentication Model**:
  - Receiver `com.artemis.helper/.TokenReceiver` (`com.artemis.helper.SET_TOKEN`) is protected by `android.permission.WRITE_SECURE_SETTINGS`, which only the ADB shell user holds (`adb shell am broadcast`).
  - `CommandServer.java` requires `X-Artemis-Token` (constant-time `TokenStore.matches`) on all routes except `GET /ping` / `cmd="ping"` (which only reveals foreground `package` and `activity` when authenticated).
- **Supported HTTP/RPC Routes**:
  - `GET /ping` — health, `version_code`, `protocol_version`, `token_set`, `authenticated`, foreground `package`/`activity` (if authed)
  - `GET /snapshot?fields=xml` — atomic XML hierarchy + screenshot (`screenshot_base64` on Android 11+)
  - `GET /dump?fields=xml,elements&include_invisible=1` — normalized JSON hierarchy + element list
  - `GET /dump_xml` — UIAutomator-compatible XML hierarchy
  - `POST /action` — JSON `{ cmd, ... }`: `tap`, `double_tap`, `long_press`, `swipe`, `type`, `clear`, `clipboard`, `global` (`back`, `home`, `recents`, `notifications`, `quick_settings`, `power_dialog`, `toggle_split_screen`, `lock_screen`, `take_screenshot`)

---

## 3. Dependencies & Licenses Audit

- **Root License (`LICENSE`)**: Apache License 2.0, Copyright 2026 Google LLC.
- **Third-Party Attribution (`third_party/mobile_use/METADATA`, `NOTICE`)**:
  - `minitap-ai/mobile-use` (`v3.6.3`), Apache License 2.0, Copyright 2025–2026 Minitap, Inc.
  - Retained in `artifacts/api-server/src/eren/android/vendor/artemis-accessibility-helper/MOBILE_USE_NOTICE` and `MOBILE_USE_METADATA`.
- **Upstream Python Dependencies (`pyproject.toml`)**:
  - Core automation: `adbutils>=2.12.0`, `uiautomator2>=3.5.0`, `pillow>=10.0.0`, `opencv-python>=4.9.0.80`, `numpy>=1.26.0`, `scipy>=1.13.0`
  - Rejected runtime stack: `langgraph`, `langchain*`, `google-genai`, `fastapi`, `uvicorn`, `typer`, `rich`, `posthog`

---

## 4. Upstream Test Baseline & Host Platform Assumptions

- **Upstream Pytest Baseline**: `NOT_VERIFIED` inside container because container runs `Python 3.11.2` (upstream requires `>=3.12`) and lacks `pytest`, `uv`, and `adb`. Recorded honestly in verification reports.
- **Eren Host Baseline**: `npm run typecheck` passed; `npm run test:phase7 --workspace=@workspace/api-server` passed 8/8 tests.
- **Platform Assumptions & Architecture Impact**:
  - Upstream assumes local USB/TCP ADB on the same host where Python runs.
  - Because Eren runs in a cloud container without USB/emulator ADB, Eren separates the architecture cleanly into:
    1. **Cloud Server Subsystem (`artifacts/api-server/src/eren/android/`)**: Pure TypeScript modules (hierarchy parser, normalized coordinates, hit testing, native Node zlib PNG diff, prompt-injection sanitization, per-device FIFO locking, relay hub, observation/action/orchestrator integration). Zero Python or OpenCV dependencies needed in cloud runtime.
    2. **Local Eren Android Device Host (`packages/eren-android-host/`)**: Runs on the developer/user workstation alongside `adb`, discovers devices, manages `ArtemisAccessibilityHelper.apk`, enforces `UIAutomator2` fallback, and establishes an **authenticated outbound WebSocket relay** (`ws://`/`wss://`) to Eren. ADB is never exposed publicly.

---

## 5. Component Adoption Matrix (Adopt / Adapt / Reject)

| Upstream Module / Capability | Decision | Target in Eren | Notes |
|---|---|---|---|
| `packages/artemis-accessibility-helper/ArtemisAccessibilityHelper.apk` & manifest/notices | **ADOPT (Vendor Asset)** | `artifacts/api-server/src/eren/android/vendor/artemis-accessibility-helper/` + `packages/eren-android-host` | Pinned SHA-256 verified before install (`133e373fe03615c251cd74b03a222e02415b61969`). |
| `artemis/drivers/android/hierarchy.py` & `normalize_helper_elements` | **ADAPT (TypeScript)** | `artifacts/api-server/src/eren/android/hierarchy.ts` | Dual XML + JSON normalizer, indexed interactive node extraction, `[left, top, right, bottom]` & center coordinates. |
| `artemis/utils/coordinates.py` | **ADAPT (TypeScript)** | `artifacts/api-server/src/eren/android/coordinates.ts` | Normalized `0..1000` <-> pixel coordinate scaling, clamping, swipe vector helpers. |
| `artemis/utils/element_hit_test.py` & `find_element_at_coords` | **ADAPT (TypeScript)** | `artifacts/api-server/src/eren/android/hit-test.ts` | Smallest-area leaf node lookup preferring accessibility XML nodes over OCR boxes. |
| `artemis/utils/image_diff.py` (`check_ui_change`, `wait_for_screen_stability`) | **ADAPT (Pure Node PNG Diff)** | `artifacts/api-server/src/eren/android/image-diff.ts` | Reimplemented with `node:zlib` PNG inflate + scanline filter reconstruction (no OpenCV/Python needed); status-bar top 10% + nav-bar bottom 5% masking + ROI diff. |
| `artemis/runtime/helper_manager.py` & `accessibility_client.py` | **ADAPT (TypeScript Local Host)** | `packages/eren-android-host/src/helper-client.ts` | Dynamic `adb forward tcp:0 tcp:18888`, `transport_id` staleness check, `TokenReceiver` broadcast, 401 re-push, UiAutomation conflict handling. |
| `artemis/clients/screen_client_factory.py` (`uiautomator2` fallback) | **ADAPT (TypeScript Local Host)** | `packages/eren-android-host/src/uiautomator-fallback.ts` | Fallback to `adb shell uiautomator dump` + `adb shell input ...` + `adb exec-out screencap -p` when helper is unavailable. |
| `artemis/runtime/device_lock.py` | **ADAPT (Cloud + Host)** | `packages/eren-android-host/src/device-lock.ts` & `relay-hub.ts` | Strict per-device FIFO queue and lock lease across both cloud relay and local host. |
| `artemis/mcp/actuators/adb.py` | **ADAPT (TypeScript)** | `artifacts/api-server/src/eren/android/action-engine.ts` | Supports click, double_tap, long_press, swipe, scroll, keyboard/type/clear, back, home, app_launch, app_switch, action_sequence with freshness & diff verification. |
| `artemis/core/diagnostics/readiness.py` | **ADAPT (TypeScript)** | `packages/eren-android-host/src/adb.ts` & `orchestrator-adapter.ts` | Ordered diagnostics (`adb`, `rsa_keys`, `device_state`, `helper_apk`, `accessibility_service`, `relay_connection`). |
| `artemis/graph/*`, `artemis/agents/*` (LangGraph/independent agent) | **REJECT** | — | Eren already owns intent classification, DAG planning (`eren_workflows`), model routing, memory, approvals, and final reporting. |
| `artemis/llm/*` & model router | **REJECT** | — | Eren's `model-router.ts` (`gemma`, `flash_lite`, `vision`, `advanced`) owns all model selection and cost/vision enforcement. |
| `apps/admin_console/*` (Standalone UI) | **REJECT** | — | Integrated directly inside Eren's existing `ErenLiveCockpit` rather than a separate disconnected dashboard. |
| Browser/Web engines | **REJECT** | — | Eren already owns Playwright/Chromium Cloud Browser (`eren/browser`). |
