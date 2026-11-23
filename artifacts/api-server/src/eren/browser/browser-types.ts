import type { CloudBrowserSessionStatus, ModelRoutingCategory } from "@workspace/db";

export type BrowserViewportPreset = "desktop" | "mobile" | "tablet" | "custom";

export type BrowserObservationMode = "adaptive" | "dom_only" | "full_visual";

export type BrowserScreenshotTrigger =
  | "visual_grounding"
  | "handoff_inspection"
  | "verification"
  | "ambiguity"
  | "explicit"
  | "initial_load"
  | "skipped_dom_sufficient"
  | "budget_skipped";

export type BrowserFailureClassification =
  | "retryable"
  | "escalate_model"
  | "human_handoff"
  | "fatal";

export interface BrowserViewportSpec {
  preset: BrowserViewportPreset;
  width: number;
  height: number;
  deviceScaleFactor: number;
}

export interface BrowserBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserScrollState {
  x: number;
  y: number;
  maxX: number;
  maxY: number;
}

export interface DomInteractiveElement {
  elementId: string;
  index: number;
  tag: string;
  role: string;
  accessibleName: string;
  label?: string;
  placeholder?: string;
  text?: string;
  inputType?: string;
  name?: string;
  testId?: string;
  href?: string;
  disabled: boolean;
  checked?: boolean;
  required?: boolean;
  validationMessage?: string;
  isSensitive: boolean;
  visible: boolean;
  obscured: boolean;
  boundingBox: BrowserBoundingBox;
  selectorHint: string;
  locatorStrategy:
    | "role"
    | "label"
    | "placeholder"
    | "testid"
    | "text"
    | "css"
    | "coordinate";
}

export interface AccessibilityNodeSummary {
  role: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  children?: AccessibilityNodeSummary[];
}

export interface DomIntelligenceSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: BrowserScrollState;
  headings: string[];
  navItems: Array<{ text: string; href?: string }>;
  visibleTextExcerpt: string;
  formValidationErrors: string[];
  interactiveElements: DomInteractiveElement[];
  accessibilityTree?: AccessibilityNodeSummary | null;
  signals: {
    hasPasswordField: boolean;
    captchaDetected: boolean;
    captchaReasons: string[];
    mfaDetected: boolean;
    mfaReasons: string[];
    loginWallDetected: boolean;
  };
}

export interface NetworkEventSummary {
  url: string;
  method: string;
  resourceType: string;
  status?: number;
  ok: boolean;
  failedReason?: string;
  redirectedFromUrl?: string;
  timestamp: string;
}

export interface NetworkIntelligenceSnapshot {
  mainDocumentStatus?: number;
  redirectChain: string[];
  recentRequests: NetworkEventSummary[];
  failedRequestCount: number;
  httpErrorCount: number;
  consoleErrors: string[];
  pageErrors: string[];
  blockedRequests: string[];
  inflightCount: number;
  isLikelyLoading: boolean;
}

export interface BrowserScreenshotArtifact {
  screenshotId: string;
  browserSessionId: string;
  tabId: string;
  userId: string;
  mimeType: "image/jpeg" | "image/png";
  base64Data: string;
  width: number;
  height: number;
  byteLength: number;
  capturedAt: string;
  fullPage: boolean;
  isElementScreenshot?: boolean;
  storageBackend?: "local_disk" | "external_store" | "memory_fallback";
  storageKey?: string;
  sha256?: string;
}

export interface BrowserObservationSnapshot {
  observationId: string;
  browserSessionId: string;
  tabId: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: BrowserScrollState;
  screenshotId: string | null;
  screenshotMimeType?: "image/jpeg" | "image/png";
  screenshotByteLength?: number;
  screenshotTrigger?: BrowserScreenshotTrigger;
  observationMode?: BrowserObservationMode;
  screenshotCaptured?: boolean;
  storageBackend?: "local_disk" | "external_store" | "memory_fallback";
  storageKey?: string;
  sha256?: string;
  contentHash: string;
  cached: boolean;
  capturedAt: string;
  dom: DomIntelligenceSnapshot;
  network: NetworkIntelligenceSnapshot;
  untrustedPageContext: string;
  visualUnderstanding?: VisualPageSummary;
}

export interface VisualDetectedElement {
  elementId?: string;
  label: string;
  role: string;
  x?: number;
  y?: number;
  confidence?: number;
}

export interface VisualPageSummary {
  screenshotId: string | null;
  viewport: { width: number; height: number };
  pageDescription: string;
  detectedElements: VisualDetectedElement[];
  candidateActions: string[];
  summary: string;
  modelUsed: string;
  confidence: number;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  uncertainty?: string;
  ocrTextExcerpt?: string;
  timestamp: string;
}

export interface GroundedCoordinateTarget {
  screenshotId: string;
  viewport: { width: number; height: number };
  scroll: BrowserScrollState;
  contentHash: string;
  url: string;
  x: number;
  y: number;
}

export interface GroundedElementResolution {
  ok: boolean;
  method: "semantic_dom" | "visual_grounding" | "explicit_coordinate" | "none";
  confidence: number;
  targetDescription: string;
  element?: DomInteractiveElement;
  coordinate?: GroundedCoordinateTarget;
  modelUsed?: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  refusalReason?:
    | "low_confidence"
    | "stale_coordinates"
    | "vision_model_required"
    | "target_not_found"
    | "policy_blocked";
  message?: string;
}

export type BrowserActionType =
  | "open_session"
  | "navigate"
  | "observe"
  | "click"
  | "type"
  | "fill"
  | "fill_form"
  | "select"
  | "press"
  | "submit"
  | "scroll"
  | "wait"
  | "tab_open"
  | "tab_switch"
  | "tab_close"
  | "screenshot"
  | "pause"
  | "resume"
  | "close";

export type ConsequentialActionCategory =
  | "send_message"
  | "publish_post"
  | "purchase_checkout"
  | "delete_data"
  | "change_security_settings";

export interface BrowserApprovalGatePayload {
  approvalId: string;
  browserSessionId: string;
  tabId: string;
  actionType: BrowserActionType;
  category: ConsequentialActionCategory;
  targetDescription: string;
  url: string;
  riskTier: "high";
  reason: string;
  paramsHash?: string;
  requestedAt: string;
  pendingRequest: BrowserActionRequest;
}

export interface BrowserHandoffPayload {
  handoffId: string;
  browserSessionId: string;
  tabId: string;
  reason: "captcha" | "mfa_or_otp" | "login_wall" | "low_confidence" | "unsupported_auth";
  message: string;
  url: string;
  screenshotId?: string | null;
  requestedAt: string;
}

export type BrowserVerificationStatus = "REAL" | "FIXTURE" | "NOT_VERIFIED";

export interface BrowserVerificationReport {
  status: BrowserVerificationStatus;
  verified: boolean;
  reason: string;
  checks: Array<{
    name: string;
    passed: boolean;
    detail: string;
  }>;
  urlChanged: boolean;
  domChanged: boolean;
  networkOk: boolean;
}

export interface BrowserRecoveryAttempt {
  strategy:
    | "dismiss_overlay"
    | "scroll_into_view"
    | "settle_wait"
    | "backoff_wait"
    | "reload_reobserve"
    | "reattach_session"
    | "escalate_handoff";
  attempted: boolean;
  recovered: boolean;
  detail: string;
  backoffMs?: number;
}

export interface BrowserFormFieldSpec {
  target?: string;
  selector?: string;
  text?: string;
  value?: string;
  mode?: "fill" | "type" | "select";
}

export interface BrowserActionRequest {
  action: BrowserActionType;
  url?: string;
  tabId?: string;
  target?: string;
  selector?: string;
  text?: string;
  key?: string;
  value?: string;
  fields?: BrowserFormFieldSpec[];
  submitAfter?: boolean;
  scrollDirection?: "down" | "up" | "top" | "bottom";
  scrollPixels?: number;
  waitMs?: number;
  waitForText?: string;
  fullPage?: boolean;
  observationMode?: BrowserObservationMode;
  screenshotTrigger?: BrowserScreenshotTrigger;
  maxObservationAgeMs?: number;
  allowScreenshotCapture?: boolean;
  expectedObservationId?: string;
  expectedContentHash?: string;
  expectedViewport?: {
    width: number;
    height: number;
  };
  coordinates?: {
    screenshotId: string;
    x: number;
    y: number;
    viewportWidth?: number;
    viewportHeight?: number;
  };
  verify?: {
    expectedUrlIncludes?: string;
    expectedText?: string;
    expectedSelector?: string;
    requireDomChange?: boolean;
    requireHttpOk?: boolean;
  };
  approvedActionId?: string;
  approvedParamsHash?: string;
  expectedUrlPrefix?: string;
  bypassApprovalForTest?: boolean;
  groundingMode?: "auto" | "dom_only" | "visual";
  modelId?: string;
  signal?: AbortSignal;
}

export interface BrowserTracePayload {
  browserSessionId: string;
  url: string;
  tabId: string;
  tabTitle: string;
  actionType: BrowserActionType;
  targetDescription: string;
  status:
    | "completed"
    | "waiting_for_approval"
    | "waiting_for_user"
    | "blocked"
    | "failed";
  durationMs: number;
  verificationStatus: BrowserVerificationStatus;
  screenshotId: string | null;
  modelUsed?: string;
  modelCategory?: ModelRoutingCategory;
  confidence?: number;
  error?: string;
}

export interface BrowserActionResult {
  ok: boolean;
  status:
    | "completed"
    | "waiting_for_approval"
    | "waiting_for_user"
    | "blocked"
    | "failed";
  browserSessionId: string;
  tabId: string;
  tabTitle: string;
  url: string;
  actionType: BrowserActionType;
  targetDescription: string;
  durationMs: number;
  observation?: BrowserObservationSnapshot;
  verification: BrowserVerificationReport;
  grounding?: GroundedElementResolution;
  recoveryAttempts?: BrowserRecoveryAttempt[];
  approvalRequired?: BrowserApprovalGatePayload;
  handoffRequired?: BrowserHandoffPayload;
  trace: BrowserTracePayload;
  modelCategory?: ModelRoutingCategory;
  failureClassification?: BrowserFailureClassification;
  unexpectedState?: {
    detected: boolean;
    reasons: string[];
    overlayDetected: boolean;
    unexpectedNavigation: boolean;
    loadingStalled: boolean;
  };
  error?: string;
}

export interface CloudBrowserTabRecord {
  id: string;
  browserSessionId: string;
  userId: string;
  tabIndex: number;
  title: string;
  url: string;
  active: boolean;
  history: Array<{ url: string; title: string; visitedAt: string }>;
  lastVisitedAt: string;
  closedAt: string | null;
  createdAt: string;
}

export interface CloudBrowserSessionRecord {
  id: string;
  userId: string;
  projectId: string;
  autonomyTaskId: string | null;
  erenSessionId: string | null;
  status: CloudBrowserSessionStatus;
  activeTabId: string | null;
  viewport: { width: number; height: number };
  lastUrl: string | null;
  lastTitle: string | null;
  lastScreenshotId: string | null;
  recoveryCount: number;
  hasEncryptedStorageState: boolean;
  expiresAt: string;
  lastActivityAt: string;
  closedAt: string | null;
  pendingApproval: BrowserApprovalGatePayload | null;
  pendingHandoff: BrowserHandoffPayload | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CloudBrowserPolicyOptions {
  /**
   * Explicit non-default allowlist for trusted local HTTP test harnesses ONLY.
   * Empty by default so private/loopback/metadata origins remain blocked.
   */
  allowedLocalOrigins?: string[];
  allowHttpForTest?: boolean;
  maxSessionsPerUser?: number;
  maxTabsPerSession?: number;
  maxActionsPerTask?: number;
  resolveDns?: (hostname: string) => Promise<Array<{ address: string }>>;
}

export interface BrowserModelUsageTelemetry {
  modelUsed: string;
  tier: "routine" | "complex_visual";
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  screenshotCount: number;
}
