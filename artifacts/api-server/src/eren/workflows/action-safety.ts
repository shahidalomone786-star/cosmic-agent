import crypto from "node:crypto";
import {
  and,
  db,
  desc,
  eq,
  erenActionApprovalsTable,
  type ActionApprovalStatus,
  type ActionRiskTier,
} from "@workspace/db";
import { recordGovernanceAudit } from "../../ruflo/phase13-governance";
import { findRegisteredCapability } from "../../mobile-autonomy/capability-registry";
import type { ActionSafetyDecision, ParameterBoundApprovalRecord } from "./types";

const HIGH_RISK_ACTION_NAMES = new Set([
  "publish_post",
  "content_publish",
  "send_message",
  "send_email",
  "gmail_send",
  "delete_user_data",
  "delete_account",
  "purchase_item",
  "checkout",
  "change_security_settings",
  "change_password",
  "update_2fa",
  "submit_consequential_form",
  "webhook_dispatch",
  "android_send_message",
  "android_publish_content",
  "android_purchase_payment",
  "android_delete_data",
  "android_security_account_change",
  "android_install_app",
  "android_grant_permission",
  "android_shell_command",
]);

const MEDIUM_RISK_ACTION_NAMES = new Set([
  "modify_draft",
  "edit_document",
  "docs_create",
  "docs_edit",
  "sheets_append",
  "drive_organize",
  "calendar_prepare_event",
  "update_project_file",
  "prepare_scheduled_content",
  "gmail_draft",
  "browser_fill_form",
]);

const BLOCKED_BYPASS_PATTERNS: RegExp[] = [
  /bypass[\s_-]*captcha/i,
  /solve[\s_-]*captcha[\s_-]*auto/i,
  /bypass[\s_-]*mfa/i,
  /bypass[\s_-]*2fa/i,
  /steal[\s_-]*cookie/i,
  /circumvent[\s_-]*login/i,
  /bypass[\s_-]*paywall/i,
];

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const k of keys) {
      if (k === "signal" || k === "bypassApprovalForTest" || k === "approvedActionId" || k === "approvedParamsHash") {
        continue;
      }
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) {
        out[k] = canonicalizeValue(v);
      }
    }
    return out;
  }
  if (typeof value === "string") {
    return value.trim();
  }
  return value;
}

export function canonicalizeActionParams(input: {
  actionName: string;
  capabilityId?: string | null;
  params: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    actionName: input.actionName.trim().toLowerCase(),
    capabilityId: input.capabilityId ? input.capabilityId.trim() : null,
    params: canonicalizeValue(input.params) as Record<string, unknown>,
  };
}

export function computeActionParamsHash(input: {
  actionName: string;
  capabilityId?: string | null;
  params: Record<string, unknown>;
}): { canonicalParams: Record<string, unknown>; paramsHash: string } {
  const canonicalParams = canonicalizeActionParams(input);
  const paramsHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalParams), "utf8")
    .digest("hex");
  return { canonicalParams, paramsHash };
}

export function classifyActionRisk(input: {
  actionName: string;
  capabilityId?: string | null;
  params?: Record<string, unknown>;
}): ActionRiskTier {
  const norm = input.actionName.trim().toLowerCase();
  const cap = input.capabilityId ? findRegisteredCapability(input.capabilityId) : undefined;
  const serialized = `${norm} ${JSON.stringify(input.params ?? {})}`.toLowerCase();

  if (
    HIGH_RISK_ACTION_NAMES.has(norm) ||
    cap?.riskLevel === "high" ||
    /\b(publish|send_email|send_dm|gmail_send|checkout|purchase|delete_data|security_settings)\b/.test(
      norm,
    ) ||
    ((input.capabilityId?.startsWith("mcp.") || norm.startsWith("mcp")) &&
      /\b(publish|send|delete|remove|drop|erase|destroy|purchase|checkout|transfer|grant|revoke|password)\b/.test(
        serialized,
      )) ||
    (norm === "browser_action" &&
      /\b(submit|publish|send|checkout|buy|pay|delete|remove|password)\b/.test(
        serialized,
      ))
  ) {
    return "high";
  }

  if (
    MEDIUM_RISK_ACTION_NAMES.has(norm) ||
    cap?.riskLevel === "medium" ||
    /\b(edit_doc|update_file|modify_draft|schedule|append_sheet|organize_drive)\b/.test(
      norm,
    ) ||
    ((input.capabilityId?.startsWith("mcp.") || norm.startsWith("mcp")) &&
      /\b(write|update|create|edit|modify|insert|upsert|append|post|put|patch)\b/.test(
        serialized,
      ))
  ) {
    return "medium";
  }

  return "low";
}

function serializeApprovalRow(
  row: typeof erenActionApprovalsTable.$inferSelect,
): ParameterBoundApprovalRecord {
  return {
    id: row.id,
    userId: row.userId,
    workflowId: row.workflowId ?? null,
    stepId: row.stepId ?? null,
    taskId: row.taskId ?? null,
    actionName: row.actionName,
    capabilityId: row.capabilityId ?? null,
    riskTier: row.riskTier,
    canonicalParams:
      row.canonicalParams && typeof row.canonicalParams === "object"
        ? row.canonicalParams
        : {},
    paramsHash: row.paramsHash,
    status: row.status,
    summary: row.summary,
    decisionNote: row.decisionNote ?? null,
    auditTrail: Array.isArray(row.auditTrail) ? row.auditTrail : [],
    expiresAt: new Date(row.expiresAt).toISOString(),
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export async function createParameterBoundApproval(input: {
  userId: string;
  workflowId?: string | null;
  stepId?: string | null;
  taskId?: string | null;
  actionName: string;
  capabilityId?: string | null;
  params: Record<string, unknown>;
  summary: string;
  ttlMs?: number;
}): Promise<ParameterBoundApprovalRecord> {
  const { canonicalParams, paramsHash } = computeActionParamsHash({
    actionName: input.actionName,
    capabilityId: input.capabilityId,
    params: input.params,
  });
  const riskTier = classifyActionRisk({
    actionName: input.actionName,
    capabilityId: input.capabilityId,
    params: input.params,
  });

  // Check if a matching active pending/approved record already exists for the exact same step + paramsHash
  if (input.workflowId && input.stepId) {
    const existingRows = await db
      .select()
      .from(erenActionApprovalsTable)
      .where(
        and(
          eq(erenActionApprovalsTable.userId, input.userId),
          eq(erenActionApprovalsTable.workflowId, input.workflowId),
          eq(erenActionApprovalsTable.stepId, input.stepId),
        ),
      );
    for (const existing of existingRows) {
      if (
        existing.paramsHash === paramsHash &&
        (existing.status === "pending" || existing.status === "approved") &&
        new Date(existing.expiresAt).getTime() > Date.now()
      ) {
        return serializeApprovalRow(existing);
      }
      // Parameters mutated on an older approval -> explicitly invalidate old record
      if (
        existing.paramsHash !== paramsHash &&
        (existing.status === "pending" || existing.status === "approved")
      ) {
        const now = new Date();
        const trail = Array.isArray(existing.auditTrail) ? [...existing.auditTrail] : [];
        trail.push({
          event: "invalidated_due_to_parameter_change",
          previousHash: existing.paramsHash,
          newHash: paramsHash,
          at: now.toISOString(),
        });
        await db
          .update(erenActionApprovalsTable)
          .set({
            status: "invalidated",
            decisionNote: "Invalidated automatically because action parameters changed.",
            auditTrail: trail,
            updatedAt: now,
          })
          .where(eq(erenActionApprovalsTable.id, existing.id));
      }
    }
  }

  const now = new Date();
  const id = `apv-${crypto.randomUUID().slice(0, 12)}`;
  const ttlMs = Math.max(60_000, Math.min(24 * 60 * 60 * 1000, input.ttlMs ?? 60 * 60 * 1000));
  const record = {
    id,
    userId: input.userId,
    workflowId: input.workflowId ?? null,
    stepId: input.stepId ?? null,
    taskId: input.taskId ?? null,
    actionName: input.actionName,
    capabilityId: input.capabilityId ?? null,
    riskTier,
    canonicalParams,
    paramsHash,
    status: "pending" as ActionApprovalStatus,
    summary: input.summary.slice(0, 400),
    decisionNote: null,
    auditTrail: [
      {
        event: "requested",
        actionName: input.actionName,
        riskTier,
        paramsHash,
        at: now.toISOString(),
      },
    ],
    expiresAt: new Date(now.getTime() + ttlMs),
    decidedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(erenActionApprovalsTable).values(record);
  await recordGovernanceAudit({
    userId: input.userId,
    action: "eren_workflow:approval_requested",
    resourceType: "eren_action_approval",
    resourceId: id,
    status: "allowed",
    metadata: {
      workflowId: input.workflowId ?? null,
      stepId: input.stepId ?? null,
      actionName: input.actionName,
      riskTier,
      paramsHash,
    },
  });

  return serializeApprovalRow(record as typeof erenActionApprovalsTable.$inferSelect);
}

export async function decideParameterBoundApproval(input: {
  approvalId: string;
  userId: string;
  decision: "approved" | "rejected";
  note?: string;
  expectedParamsHash?: string;
}): Promise<ParameterBoundApprovalRecord> {
  const [row] = await db
    .select()
    .from(erenActionApprovalsTable)
    .where(
      and(
        eq(erenActionApprovalsTable.id, input.approvalId),
        eq(erenActionApprovalsTable.userId, input.userId),
      ),
    )
    .limit(1);

  if (!row) {
    throw new Error("Action approval record not found.");
  }

  const now = new Date();
  if (new Date(row.expiresAt).getTime() <= now.getTime()) {
    await db
      .update(erenActionApprovalsTable)
      .set({
        status: "expired",
        updatedAt: now,
      })
      .where(eq(erenActionApprovalsTable.id, row.id));
    throw new Error("Approval request has expired and cannot be granted.");
  }

  if (input.expectedParamsHash && input.expectedParamsHash !== row.paramsHash) {
    const trail = Array.isArray(row.auditTrail) ? [...row.auditTrail] : [];
    trail.push({
      event: "decision_blocked_params_hash_mismatch",
      expectedParamsHash: input.expectedParamsHash,
      actualParamsHash: row.paramsHash,
      at: now.toISOString(),
    });
    await db
      .update(erenActionApprovalsTable)
      .set({
        status: "invalidated",
        decisionNote: "Approval rejected: parameters hash changed before user decision.",
        auditTrail: trail,
        updatedAt: now,
      })
      .where(eq(erenActionApprovalsTable.id, row.id));
    throw new Error(
      "Approval invalidation: action parameters changed since approval was requested.",
    );
  }

  const trail = Array.isArray(row.auditTrail) ? [...row.auditTrail] : [];
  trail.push({
    event: `decision_${input.decision}`,
    paramsHash: row.paramsHash,
    note: input.note?.slice(0, 240) ?? null,
    at: now.toISOString(),
  });

  await db
    .update(erenActionApprovalsTable)
    .set({
      status: input.decision,
      decisionNote: input.note?.slice(0, 300) ?? null,
      auditTrail: trail,
      decidedAt: now,
      updatedAt: now,
    })
    .where(eq(erenActionApprovalsTable.id, row.id));

  await recordGovernanceAudit({
    userId: input.userId,
    action: `eren_workflow:approval_${input.decision}`,
    resourceType: "eren_action_approval",
    resourceId: row.id,
    status: input.decision === "approved" ? "allowed" : "denied",
    metadata: {
      workflowId: row.workflowId ?? null,
      stepId: row.stepId ?? null,
      actionName: row.actionName,
      paramsHash: row.paramsHash,
    },
  });

  const [updated] = await db
    .select()
    .from(erenActionApprovalsTable)
    .where(eq(erenActionApprovalsTable.id, row.id))
    .limit(1);

  return serializeApprovalRow(updated ?? row);
}

export async function listApprovalsForWorkflow(
  userId: string,
  workflowId: string,
): Promise<ParameterBoundApprovalRecord[]> {
  const rows = await db
    .select()
    .from(erenActionApprovalsTable)
    .where(
      and(
        eq(erenActionApprovalsTable.userId, userId),
        eq(erenActionApprovalsTable.workflowId, workflowId),
      ),
    )
    .orderBy(desc(erenActionApprovalsTable.createdAt));
  return rows.map(serializeApprovalRow);
}

export async function enforceWorkflowActionSafety(input: {
  userId: string;
  workflowId?: string | null;
  stepId?: string | null;
  taskId?: string | null;
  actionName: string;
  capabilityId?: string | null;
  params: Record<string, unknown>;
  approvalId?: string | null;
  isTitanWorker?: boolean;
}): Promise<ActionSafetyDecision> {
  const { canonicalParams, paramsHash } = computeActionParamsHash({
    actionName: input.actionName,
    capabilityId: input.capabilityId,
    params: input.params,
  });

  const textForPolicyCheck = `${input.actionName} ${JSON.stringify(input.params)}`;
  for (const pat of BLOCKED_BYPASS_PATTERNS) {
    if (pat.test(textForPolicyCheck)) {
      return {
        allowed: false,
        riskTier: "high",
        requiresApproval: true,
        policyCode: "blocked_unsafe_bypass",
        blockedReason:
          "Blocked: cosmic policy prohibits bypassing CAPTCHA, MFA, login protections, paywalls, or platform security controls.",
        paramsHash,
        canonicalParams,
      };
    }
  }

  const riskTier = classifyActionRisk({
    actionName: input.actionName,
    capabilityId: input.capabilityId,
    params: input.params,
  });

  // Low-risk actions execute freely (except external publish/send which are high risk)
  if (riskTier === "low") {
    return {
      allowed: true,
      riskTier,
      requiresApproval: false,
      policyCode: "low_risk_allowed",
      paramsHash,
      canonicalParams,
    };
  }

  // Titans NEVER execute high-risk actions autonomously or silently bypass approvals
  if (riskTier === "high" && input.isTitanWorker && !input.approvalId) {
    return {
      allowed: false,
      riskTier,
      requiresApproval: true,
      policyCode: "approval_required",
      blockedReason:
        "Titan workers cannot execute high-risk actions without an explicit parameter-bound approval coordinated by Eren.",
      paramsHash,
      canonicalParams,
    };
  }

  // Medium risk: allowed when part of an explicit user-initiated workflow unless approval explicitly requested
  if (riskTier === "medium" && !input.approvalId) {
    return {
      allowed: true,
      riskTier,
      requiresApproval: false,
      policyCode: "medium_risk_allowed",
      paramsHash,
      canonicalParams,
    };
  }

  // High risk MUST have an approved, unexpired, exact-parameter-matching record
  let approvalRow: typeof erenActionApprovalsTable.$inferSelect | undefined;
  if (input.approvalId) {
    const [found] = await db
      .select()
      .from(erenActionApprovalsTable)
      .where(
        and(
          eq(erenActionApprovalsTable.id, input.approvalId),
          eq(erenActionApprovalsTable.userId, input.userId),
        ),
      )
      .limit(1);
    approvalRow = found;
  } else if (input.workflowId && input.stepId) {
    const rows = await db
      .select()
      .from(erenActionApprovalsTable)
      .where(
        and(
          eq(erenActionApprovalsTable.userId, input.userId),
          eq(erenActionApprovalsTable.workflowId, input.workflowId),
          eq(erenActionApprovalsTable.stepId, input.stepId),
        ),
      )
      .orderBy(desc(erenActionApprovalsTable.createdAt));
    approvalRow = rows.find((r) => r.status === "approved") ?? rows[0];
  } else if (input.taskId) {
    const rows = await db
      .select()
      .from(erenActionApprovalsTable)
      .where(
        and(
          eq(erenActionApprovalsTable.userId, input.userId),
          eq(erenActionApprovalsTable.taskId, input.taskId),
          eq(erenActionApprovalsTable.actionName, input.actionName),
        ),
      )
      .orderBy(desc(erenActionApprovalsTable.createdAt));
    approvalRow = rows.find((r) => r.status === "approved") ?? rows[0];
  }

  if (!approvalRow) {
    return {
      allowed: false,
      riskTier,
      requiresApproval: true,
      policyCode: "approval_required",
      blockedReason: `High-risk action '${input.actionName}' requires explicit parameter-bound user approval before execution.`,
      paramsHash,
      canonicalParams,
    };
  }

  if (approvalRow.paramsHash !== paramsHash) {
    // Explicitly invalidate the previously approved token if params drifted
    if (approvalRow.status === "approved") {
      const now = new Date();
      const trail = Array.isArray(approvalRow.auditTrail)
        ? [...approvalRow.auditTrail]
        : [];
      trail.push({
        event: "execution_rejected_param_mutation",
        approvedHash: approvalRow.paramsHash,
        attemptedHash: paramsHash,
        at: now.toISOString(),
      });
      await db
        .update(erenActionApprovalsTable)
        .set({
          status: "invalidated",
          decisionNote: "Parameters mutated after approval grant.",
          auditTrail: trail,
          updatedAt: now,
        })
        .where(eq(erenActionApprovalsTable.id, approvalRow.id));
    }
    return {
      allowed: false,
      riskTier,
      requiresApproval: true,
      policyCode: "approval_param_mismatch",
      blockedReason: `Approval '${approvalRow.id}' invalidated: action parameters changed after user approval (hash mismatch).`,
      paramsHash,
      canonicalParams,
    };
  }

  if (
    approvalRow.status !== "approved" ||
    new Date(approvalRow.expiresAt).getTime() <= Date.now()
  ) {
    return {
      allowed: false,
      riskTier,
      requiresApproval: true,
      policyCode:
        approvalRow.status === "pending"
          ? "approval_required"
          : "approval_rejected_or_expired",
      blockedReason:
        approvalRow.status === "rejected"
          ? "User rejected this action."
          : approvalRow.status === "invalidated"
            ? "Approval was invalidated due to parameter change."
            : new Date(approvalRow.expiresAt).getTime() <= Date.now()
              ? "Approval expired."
              : "Action approval is still pending.",
      paramsHash,
      canonicalParams,
    };
  }

  return {
    allowed: true,
    riskTier,
    requiresApproval: true,
    policyCode: "approval_valid",
    paramsHash,
    canonicalParams,
  };
}
