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

export interface DomActiveInputElement {
  tag: string;
  role: string;
  accessibleName: string;
  inputType?: string;
  isSensitive: boolean;
  boundingBox: BrowserBoundingBox;
}

export interface DomCanvasSurface {
  index: number;
  id?: string;
  contextType: "2d" | "webgl" | "webgl2" | "unknown";
  boundingBox: BrowserBoundingBox;
  visible: boolean;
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
  activeInputElement?: DomActiveInputElement | null;
  canvases?: DomCanvasSurface[];
  signals: {
    hasPasswordField: boolean;
    captchaDetected: boolean;
    captchaReasons: string[];
    mfaDetected: boolean;
    mfaReasons: string[];
    loginWallDetected: boolean;
    hasCanvasSurface?: boolean;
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
  ocrTextExcerpt?: string;
  untrustedPageContext: string;
  visualUnderstanding?: VisualPageSummary;
}

export interface VisualDetectedElement {
  elementId?: string;
  label: string;
  role: string;
  x?: number;
  y?: number;
  boundingBox?: BrowserBoundingBox;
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
  boundingBox?: BrowserBoundingBox;
}

export interface GroundedElementResolution {
  ok: boolean;
  method: "semantic_dom" | "visual_grounding" | "explicit_coordinate" | "none";
  confidence: number;
  targetDescription: string;
  element?: DomInteractiveElement;
  coordinate?: GroundedCoordinateTarget;
  boundingBox?: BrowserBoundingBox;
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
  | "go_back"
  | "go_forward"
  | "refresh"
  | "observe"
  | "click"
  | "double_click"
  | "right_click"
  | "hover"
  | "mouse_move"
  | "mouse_drag"
  | "type"
  | "fill"
  | "fill_form"
  | "select"
  | "press"
  | "keyboard_shortcut"
  | "submit"
  | "scroll"
  | "wait"
  | "tab_open"
  | "tab_switch"
  | "tab_close"
  | "screenshot"
  | "computer_use"
  | "pause"
  | "resume"
  | "close";

export type LiveTransportMode =
  | "websocket_adaptive_jpeg"
  | "sse_fallback";

export interface BrowserOverlayState {
  viewport: { width: number; height: number };
  activeTabId: string;
  cursor?: { x: number; y: number; timestamp: string };
  lastClick?: {
    x: number;
    y: number;
    button: "left" | "right" | "middle";
    clickCount: number;
    label?: string;
    timestamp: string;
  };
  scroll?: {
    direction: "down" | "up" | "left" | "right" | "top" | "bottom";
    deltaX: number;
    deltaY: number;
    scrollX: number;
    scrollY: number;
    timestamp: string;
  };
  drag?: {
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    label?: string;
    timestamp: string;
  };
  keyboard?: {
    kind: "type" | "fill" | "press" | "shortcut";
    label: string;
    isSensitive?: boolean;
    timestamp: string;
  };
  activeInputElement?: DomActiveInputElement | null;
  navigation?: {
    url: string;
    title: string;
    transitionType:
      | "navigate"
      | "back"
      | "forward"
      | "refresh"
      | "tab_switch"
      | "tab_open"
      | "page_load";
    timestamp: string;
  };
  updatedAt: string;
}

export type BrowserTimelineEventType =
  | "browser_opened"
  | "page_loading"
  | "screenshot_captured"
  | "visual_observation_completed"
  | "mouse_moved"
  | "element_clicked"
  | "double_clicked"
  | "right_clicked"
  | "drag_performed"
  | "text_typed"
  | "page_scrolled"
  | "back_navigation"
  | "forward_navigation"
  | "refresh"
  | "tab_opened"
  | "tab_switched"
  | "tab_closed"
  | "action_verified"
  | "human_approval_requested"
  | "human_handoff_requested"
  | "task_paused"
  | "task_resumed"
  | "task_stopped"
  | "task_completed"
  | "error";

export interface BrowserTimelineEvent {
  id: string;
  browserSessionId: string;
  taskId?: string | null;
  tabId?: string | null;
  userId: string;
  sequence: number;
  eventType: BrowserTimelineEventType;
  target: string;
  result: string;
  verificationStatus: BrowserVerificationStatus;
  screenshotId?: string | null;
  durationMs?: number | null;
  overlay?: Partial<BrowserOverlayState>;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface LiveStreamPerformanceMetrics {
  transport: LiveTransportMode | "disconnected";
  frameSeq: number;
  droppedFrames: number;
  fps: number;
  jpegQuality: number;
  captureLatencyMs: number;
  avgCaptureLatencyMs: number;
  actionToFrameLatencyMs: number | null;
  lastFrameBytes: number;
  totalBytesSent: number;
  bandwidthBps: number;
  processRssBytes: number;
  cpuUserMs: number;
  liveObservationEnabled: boolean;
  subscriberCount: number;
  visibleSubscriberCount: number;
  lastFrameAt: string | null;
}

export interface CanvasCompatibilityReport {
  hasCanvas: boolean;
  canvasCount: number;
  canvases: DomCanvasSurface[];
  mode: "canvas_visual_grounding" | "standard_dom_and_visual";
  supportedInteractions: string[];
  limitations: string[];
}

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
  actionDetails?: {
    recipient?: string;
    messagePreview?: string;
    targetAction?: string;
    summary?: string;
  };
  requestedAt: string;
  pendingRequest: BrowserActionRequest;
}

export interface BrowserHandoffCandidate {
  label: string;
  detail?: string;
  target?: string;
}

export interface BrowserHandoffPayload {
  handoffId: string;
  browserSessionId: string;
  tabId: string;
  reason:
    | "captcha"
    | "mfa_or_otp"
    | "login_wall"
    | "low_confidence"
    | "unsupported_auth"
    | "ambiguity";
  message: string;
  url: string;
  screenshotId?: string | null;
  candidates?: BrowserHandoffCandidate[];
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
  visualChanged?: boolean;
  visualDiffRatio?: number;
  beforeScreenshotId?: string | null;
  afterScreenshotId?: string | null;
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

export interface BrowserDragEndpoint {
  target?: string;
  selector?: string;
  coordinates?: {
    screenshotId: string;
    x: number;
    y: number;
    viewportWidth?: number;
    viewportHeight?: number;
    scrollX?: number;
    scrollY?: number;
  };
}

export interface BrowserActionRequest {
  action: BrowserActionType;
  url?: string;
  tabId?: string;
  target?: string;
  selector?: string;
  text?: string;
  key?: string;
  modifiers?: string[];
  value?: string;
  goal?: string;
  fields?: BrowserFormFieldSpec[];
  dragFrom?: BrowserDragEndpoint;
  dragTo?: BrowserDragEndpoint;
  submitAfter?: boolean;
  scrollDirection?: "down" | "up" | "left" | "right" | "top" | "bottom";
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
  expectedScroll?: {
    x: number;
    y: number;
  };
  coordinates?: {
    screenshotId: string;
    x: number;
    y: number;
    viewportWidth?: number;
    viewportHeight?: number;
    scrollX?: number;
    scrollY?: number;
  };
  verify?: {
    expectedUrlIncludes?: string;
    expectedText?: string;
    expectedSelector?: string;
    requireDomChange?: boolean;
    requireVisualChange?: boolean;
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

export interface CapturedBrowserDownload {
  relativePath: string;
  filename: string;
  byteLength: number;
  sha256: string;
  sourceUrl: string;
  savedAt: string;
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
  capturedDownloads?: CapturedBrowserDownload[];
  trace: BrowserTracePayload;
  modelCategory?: ModelRoutingCategory;
  failureClassification?: BrowserFailureClassification;
  overlay?: Partial<BrowserOverlayState>;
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
  liveObservationEnabled: boolean;
  screenshotRetentionMs: number;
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
  allowWorkspaceDownloads?: boolean;
  downloadRootDir?: string;
  downloadRelativeBase?: string;
  maxDownloadBytes?: number;
  maxSessionsPerUser?: number;
  maxTabsPerSession?: number;
  maxActionsPerTask?: number;
  encryptEvidence?: boolean;
  evidenceMasterKeyOverride?: Buffer;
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
