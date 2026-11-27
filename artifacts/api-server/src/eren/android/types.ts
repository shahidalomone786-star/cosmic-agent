/**
 * Shared TypeScript contracts for Eren's Android Device Subsystem.
 * Derived selectively from google/artemis (Apache-2.0, pinned 351ca8422f7b5b54e80a9c1ce03a222e02415b6b)
 * and integrated under Eren's existing orchestration, safety, and model routing stack.
 */

export type AndroidDeviceTransport = "usb" | "tcp" | "emulator" | "unknown";

export type AndroidDeviceConnectionState =
  | "online"
  | "offline"
  | "unauthorized"
  | "disconnected"
  | "busy";

export type AndroidObservationBackend =
  | "accessibility_helper"
  | "uiautomator2_fallback"
  | "adb_screencap_only"
  | "unavailable";

export interface AndroidUiElement {
  index: number;
  text: string;
  contentDesc: string;
  resourceId: string;
  className: string;
  clickable: boolean;
  focusable: boolean;
  focused: boolean;
  scrollable: boolean;
  editable: boolean;
  enabled: boolean;
  visible: boolean;
  isOcr?: boolean;
  /** Pixel bounds [left, top, right, bottom] */
  bounds: [number, number, number, number];
  /** Pixel center [x, y] */
  center: [number, number];
  /** Normalized 0..1000 bounds [left, top, right, bottom] */
  normalizedBounds: [number, number, number, number];
  /** Normalized 0..1000 center [x, y] */
  normalizedCenter: [number, number];
}

export interface AndroidScreenDimensions {
  width: number;
  height: number;
  densityDpi?: number;
}

export interface AndroidObservation {
  observationId: string;
  deviceId: string;
  hostId: string;
  capturedAt: string;
  expiresAt: string;
  backend: AndroidObservationBackend;
  screen: AndroidScreenDimensions;
  foregroundPackage: string | null;
  foregroundActivity: string | null;
  elements: AndroidUiElement[];
  rawXml?: string;
  sanitizedHierarchySummary: string;
  screenshotBase64: string;
  screenshotMimeType: "image/png" | "image/jpeg";
  screenshotSha256: string;
  screenshotByteLength: number;
  artifactId?: string | null;
  ocrText?: string | null;
  verificationStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
}

export type AndroidActionName =
  | "click"
  | "double_tap"
  | "long_press"
  | "swipe"
  | "scroll"
  | "type_text"
  | "clear_text"
  | "keyboard_action"
  | "back"
  | "home"
  | "recents"
  | "app_launch"
  | "app_switch"
  | "action_sequence";

export type AndroidSensitiveCategory =
  | "send_message"
  | "publish_content"
  | "purchase_payment"
  | "delete_data"
  | "security_account_change"
  | "install_app"
  | "grant_permission"
  | "shell_command";

export interface AndroidActionRequest {
  action: AndroidActionName;
  observationId?: string;
  elementIndex?: number;
  coordinates?: [number, number];
  normalizedCoordinates?: [number, number];
  endCoordinates?: [number, number];
  normalizedEndCoordinates?: [number, number];
  direction?: "up" | "down" | "left" | "right";
  durationMs?: number;
  text?: string;
  append?: boolean;
  key?: string;
  packageName?: string;
  activityName?: string;
  sequence?: Array<Omit<AndroidActionRequest, "sequence">>;
  expectedOutcome?: string;
  sensitiveCategory?: AndroidSensitiveCategory;
  approvalId?: string;
  taskId?: string;
  workflowId?: string;
  stepId?: string;
  isTitanWorker?: boolean;
  skipPostDiff?: boolean;
}

export interface AndroidUiDiffSummary {
  verifiedChanged: boolean;
  globalChangeRatio: number;
  roiChangeRatio: number | null;
  reason: string;
}

export interface AndroidActionResult {
  ok: boolean;
  action: AndroidActionName;
  verificationStatus: "REAL" | "FIXTURE" | "NOT_VERIFIED";
  resolvedPixelPoint?: [number, number];
  resolvedNormalizedPoint?: [number, number];
  endNormalizedPoint?: [number, number];
  matchedElement?: Pick<
    AndroidUiElement,
    "index" | "text" | "resourceId" | "className" | "bounds" | "normalizedBounds"
  >;
  uiDiff?: AndroidUiDiffSummary;
  beforeObservationId?: string;
  afterObservation?: AndroidObservation;
  requiresApproval?: boolean;
  approvalId?: string;
  paramsHash?: string;
  policyCode?: string;
  errorCode?: string;
  error?: string;
  durationMs: number;
}

export interface AndroidDeviceRecord {
  id: string;
  userId: string;
  hostId: string;
  serial: string;
  transportId?: string | null;
  transport: AndroidDeviceTransport;
  model: string;
  manufacturer?: string | null;
  androidVersion?: string | null;
  sdkInt?: number | null;
  connectionState: AndroidDeviceConnectionState;
  helperInstalled: boolean;
  helperEnabled: boolean;
  helperVersionCode?: number | null;
  helperProtocolVersion?: number | null;
  activeBackend: AndroidObservationBackend;
  screenWidth: number;
  screenHeight: number;
  foregroundPackage?: string | null;
  foregroundActivity?: string | null;
  selectedForUser: boolean;
  lastHeartbeatAt: string | null;
  lastObservationAt: string | null;
  diagnostics: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AndroidHostRecord {
  id: string;
  userId: string;
  hostName: string;
  platform: string;
  hostVersion: string;
  adbVersion?: string | null;
  adbPath?: string | null;
  status: "connected" | "disconnected" | "degraded";
  lastHeartbeatAt: string | null;
  pairedAt: string;
  revokedAt?: string | null;
  capabilities: Record<string, unknown>;
}

export interface AndroidDiagnosticProbe {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  isBlocker: boolean;
  detail: string;
  remediation?: string;
}

export interface AndroidDiagnosticsReport {
  verdict: "ready" | "degraded" | "blocked";
  hostId: string | null;
  deviceId: string | null;
  checkedAt: string;
  probes: AndroidDiagnosticProbe[];
}

export interface AndroidHostRelayRpcRequest {
  rpcId: string;
  method: "observe" | "act" | "diagnose" | "list_devices" | "health_check" | "install_helper";
  deviceSerial: string;
  timeoutMs: number;
  payload: Record<string, unknown>;
}

export interface AndroidHostRelayRpcResponse {
  rpcId: string;
  ok: boolean;
  result?: Record<string, unknown>;
  errorCode?: string;
  error?: string;
}
