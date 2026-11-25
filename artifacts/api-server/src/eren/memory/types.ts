import type {
  ErenMemoryCategory,
  ErenMemorySourcePrecedence,
  ErenMemoryStatus,
  ErenProjectMemoryKind,
} from "@workspace/db";

export type {
  ErenMemoryCategory,
  ErenMemorySourcePrecedence,
  ErenMemoryStatus,
  ErenProjectMemoryKind,
};

export interface ErenMemorySourceRecord {
  id: string;
  userId: string;
  memoryTable: "user" | "project";
  memoryId: string;
  projectId: string | null;
  sourceType:
    | "explicit_command"
    | "conversation"
    | "workflow"
    | "task"
    | "ui_edit"
    | "tool_call"
    | "adaptive_signal";
  sessionId: string | null;
  workflowId: string | null;
  taskId: string | null;
  excerpt: string;
  trustLevel: "user" | "verified_system" | "inferred";
  createdAt: string;
}

export interface ErenMemoryVersionRecord {
  id: string;
  userId: string;
  memoryTable: "user" | "project";
  memoryId: string;
  versionNumber: number;
  changeType:
    | "created"
    | "updated"
    | "contradiction_resolved"
    | "corrected"
    | "expired"
    | "deleted";
  previousSummary: string | null;
  newSummary: string | null;
  reason: string;
  actor: string;
  createdAt: string;
}

export interface ErenMemoryItem {
  id: string;
  memoryTable: "user" | "project";
  userId: string;
  projectId: string | null;
  category: ErenMemoryCategory;
  memoryKind: string;
  title: string;
  content: string;
  keywords: string[];
  importance: number;
  confidence: number;
  sourcePrecedence: ErenMemorySourcePrecedence;
  status: ErenMemoryStatus;
  supersededById: string | null;
  contradictionGroup: string | null;
  correctionCount: number;
  usageCount: number;
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  sources?: ErenMemorySourceRecord[];
  versions?: ErenMemoryVersionRecord[];
}

export interface ErenMemoryPreferencesRecord {
  userId: string;
  autoMemoryEnabled: boolean;
  captureProfileMemory: boolean;
  captureProjectMemory: boolean;
  captureEpisodicMemory: boolean;
  captureProceduralMemory: boolean;
  captureProjectSnapshots: boolean;
  allowEmbeddings: boolean;
  defaultRetentionDays: number | null;
  preferredResponseStyle: Record<string, unknown>;
  updatedAt: string;
}

export interface ErenProjectSnapshotRecord {
  id: string;
  userId: string;
  projectId: string;
  version: number;
  projectName: string;
  architectureSummary: string;
  techStack: string[];
  currentPhase: string;
  completedFeatures: string[];
  pendingFeatures: string[];
  importantFiles: string[];
  knownLimitations: string[];
  recentDecisions: string[];
  outstandingBugs: string[];
  lastVerification: {
    status: "REAL" | "FIXTURE" | "NOT_VERIFIED";
    summary: string;
    verifiedAt: string;
  } | null;
  sourceTimestamp: string;
  sourceWorkflowId: string | null;
  sourceSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryCandidateInput {
  scope: "user" | "project";
  category: ErenMemoryCategory;
  memoryKind: string;
  title: string;
  content: string;
  projectId?: string;
  importance?: number;
  confidence?: number;
  sourcePrecedence: ErenMemorySourcePrecedence;
  contradictionGroup?: string | null;
  keywords?: string[];
  expiresAt?: string | null;
  sourceType: ErenMemorySourceRecord["sourceType"];
  sessionId?: string | null;
  workflowId?: string | null;
  taskId?: string | null;
  excerpt?: string;
  trustLevel?: ErenMemorySourceRecord["trustLevel"];
  untrustedExternalSource?: boolean;
}

export interface RetrievedMemoryMatch {
  memory: ErenMemoryItem;
  relevanceScore: number;
  lexicalScore: number;
  semanticScore: number;
  recencyScore: number;
  importanceScore: number;
  confidenceScore: number;
  precedenceScore: number;
  matchedTerms: string[];
}

export interface MemoryAttributionSource {
  id: string;
  memoryTable: "user" | "project";
  category: ErenMemoryCategory;
  memoryKind: string;
  title: string;
  projectId: string | null;
  sourcePrecedence: ErenMemorySourcePrecedence;
  confidence: number;
  importance: number;
  relevanceScore: number;
  updatedAt: string;
  excerpt: string;
}

export interface MemoryAttributionSummary {
  projectMemoriesCount: number;
  userPreferencesCount: number;
  episodicMemoriesCount: number;
  proceduralMemoriesCount: number;
  snapshotVersion: number | null;
  summaryLabel: string;
  sources: MemoryAttributionSource[];
  usedTokens: number;
  tokenBudget: number;
}

export interface MemoryRetrievalBundle {
  enabled: boolean;
  contextBlock: string;
  estimatedTokens: number;
  matches: RetrievedMemoryMatch[];
  snapshot: ErenProjectSnapshotRecord | null;
  attribution: MemoryAttributionSummary;
  planningHints: string[];
}

export interface AdaptiveLearningSignal {
  id: string;
  kind:
    | "repeated_correction"
    | "project_convention"
    | "rejected_approach"
    | "successful_pattern"
    | "recurring_workflow";
  title: string;
  guidance: string;
  confidence: number;
  occurrences: number;
  projectId: string | null;
  sourceMemoryIds: string[];
  updatedAt: string;
}

export interface MemoryModelUsageCost {
  operation: "extraction" | "contradiction_resolution" | "snapshot_synthesis" | "embedding";
  modelCategory: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostMicroUsd: number;
  cacheHit: boolean;
  fallbackUsed: boolean;
}

export interface MemoryExtractionBatchResult {
  extractedCount: number;
  deduplicatedCount: number;
  contradictionsResolvedCount: number;
  rejectedCount: number;
  savedIds: string[];
  supersededIds: string[];
  costLedger: MemoryModelUsageCost[];
}
