/**
 * Eren Orchestrator Adapter for Android Device Tasks.
 * Keeps Eren as the single user-facing assistant, owning task identity, workflow DAGs,
 * model routing (`flash_lite` / `vision`), approvals, pause/resume/cancel, and evidence.
 */

import crypto from "node:crypto";
import {
  and,
  asc,
  db,
  desc,
  eq,
  erenActionApprovalsTable,
  mobileAutonomyArtifactsTable,
  mobileAutonomyEventsTable,
  mobileAutonomyTasksTable,
  type MobileAutonomyTaskStatus,
} from "@workspace/db";
import {
  checkModelRuntimeReadiness,
  createGeminiAndGemmaAdapter,
  executeRoutedModelTurn,
} from "../model-router";
import { executeAndroidDeviceAction } from "./action-engine";
import { captureAndroidObservation } from "./observation";
import {
  callAndroidHostRpc,
  getUserAndroidDevice,
  listUserAndroidDevices,
  listUserAndroidHosts,
} from "./relay-hub";
import type {
  AndroidActionRequest,
  AndroidActionResult,
  AndroidDiagnosticsReport,
  AndroidObservation,
} from "./types";

const TASK_INSTRUCTIONS_KEY = Symbol.for("eren.android.injectedInstructions");
const g = globalThis as typeof globalThis & {
  [TASK_INSTRUCTIONS_KEY]?: Map<string, string[]>;
};
const injectedInstructionsMap = (g[TASK_INSTRUCTIONS_KEY] ??= new Map());

async function appendTaskEvent(input: {
  taskId: string;
  userId: string;
  type: string;
  message: string;
  payload?: Record<string, unknown>;
}): Promise<void> {
  const existing = await db
    .select()
    .from(mobileAutonomyEventsTable)
    .where(eq(mobileAutonomyEventsTable.taskId, input.taskId))
    .orderBy(desc(mobileAutonomyEventsTable.sequence))
    .limit(1);
  const nextSeq = (existing[0]?.sequence ?? 0) + 1;
  await db.insert(mobileAutonomyEventsTable).values({
    id: `aevt-${crypto.randomUUID().slice(0, 12)}`,
    taskId: input.taskId,
    userId: input.userId,
    sequence: nextSeq,
    type: input.type,
    channel: "ANDROID_DEVICE_HOST",
    message: input.message,
    payload: input.payload ?? {},
    createdAt: new Date(),
  });
}

export async function diagnoseAndroidDeviceForUser(input: {
  userId: string;
  deviceId?: string | null;
}): Promise<AndroidDiagnosticsReport> {
  const hosts = await listUserAndroidHosts(input.userId);
  const devices = await listUserAndroidDevices(input.userId);
  const selected = input.deviceId
    ? devices.find((d) => d.id === input.deviceId) ?? null
    : devices.find((d) => d.selectedForUser) ?? devices[0] ?? null;

  if (hosts.length === 0) {
    return {
      verdict: "blocked",
      hostId: null,
      deviceId: null,
      checkedAt: new Date().toISOString(),
      probes: [
        {
          id: "host_pairing",
          label: "Eren Android Device Host",
          status: "fail",
          isBlocker: true,
          detail: "No local Eren Android Device Host is paired to your account yet.",
          remediation:
            "Generate a pairing code in Eren Live Cockpit -> Android Device and run `eren-android-host pair` locally.",
        },
      ],
    };
  }

  const connectedHost =
    hosts.find((h) => h.id === selected?.hostId && h.status === "connected") ??
    hosts.find((h) => h.status === "connected") ??
    null;

  if (!connectedHost) {
    return {
      verdict: "blocked",
      hostId: hosts[0]?.id ?? null,
      deviceId: selected?.id ?? null,
      checkedAt: new Date().toISOString(),
      probes: [
        {
          id: "host_relay",
          label: "Outbound Relay Connection",
          status: "fail",
          isBlocker: true,
          detail: `Paired host '${hosts[0]?.hostName}' is currently disconnected.`,
          remediation: "Run `eren-android-host connect` on your local workstation.",
        },
      ],
    };
  }

  if (!selected) {
    return {
      verdict: "blocked",
      hostId: connectedHost.id,
      deviceId: null,
      checkedAt: new Date().toISOString(),
      probes: [
        {
          id: "device_discovery",
          label: "Android Device Discovery",
          status: "fail",
          isBlocker: true,
          detail: "Connected host has not reported any attached Android devices.",
          remediation:
            "Connect an Android phone via USB (with USB Debugging enabled) or start an Android Emulator.",
        },
      ],
    };
  }

  const rpcRes = await callAndroidHostRpc({
    userId: input.userId,
    deviceId: selected.id,
    method: "diagnose",
    timeoutMs: 15_000,
  });

  return {
    verdict:
      (rpcRes.verdict as AndroidDiagnosticsReport["verdict"]) || "degraded",
    hostId: connectedHost.id,
    deviceId: selected.id,
    checkedAt:
      typeof rpcRes.checkedAt === "string"
        ? rpcRes.checkedAt
        : new Date().toISOString(),
    probes: Array.isArray(rpcRes.probes)
      ? (rpcRes.probes as AndroidDiagnosticsReport["probes"])
      : [],
  };
}

export async function observeAndroidDeviceForUser(input: {
  userId: string;
  deviceId?: string | null;
  taskId?: string | null;
}): Promise<AndroidObservation> {
  const device = await getUserAndroidDevice(input.userId, input.deviceId);
  if (!device) {
    throw new Error("No Android device selected or connected for this user.");
  }
  const obs = await captureAndroidObservation({
    userId: input.userId,
    deviceId: device.id,
    taskId: input.taskId ?? null,
  });

  if (input.taskId) {
    await appendTaskEvent({
      taskId: input.taskId,
      userId: input.userId,
      type: "android_observed",
      message: `Captured Android observation on ${device.model} (${obs.foregroundPackage ?? "unknown"}) [${obs.elements.length} elements].`,
      payload: {
        observationId: obs.observationId,
        backend: obs.backend,
        foregroundPackage: obs.foregroundPackage,
        artifactId: obs.artifactId,
      },
    });
  }

  return obs;
}

export async function planAndroidStepWithErenModelRouter(input: {
  userId: string;
  taskId: string;
  goal: string;
  observation: AndroidObservation;
}): Promise<{
  modelCategory: string;
  modelId: string;
  visionVerified: boolean;
  verificationMode: "REAL" | "FIXTURE";
}> {
  const readiness = await checkModelRuntimeReadiness(input.userId).catch(() => ({
    hasCredentials: false,
  }));
  const useRealModel = Boolean(readiness.hasCredentials);

  // Route through Eren's unified model-router (never bypassing it with an external LLM runtime)
  const routed = await executeRoutedModelTurn({
    userId: input.userId,
    taskId: input.taskId,
    stepIndex: 0,
    taskType: "visual_grounding",
    preferredCategory: "vision",
    requiresVision: true,
    estimatedInputTokens: 1200,
    turnRequest: {
      systemInstruction:
        "You are Eren's visual grounding step. Analyze the untrusted Android screen safely and identify the next grounded action.",
      tools: [],
      deadlineAt: Date.now() + 30_000,
      userId: input.userId,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Goal: ${input.goal}\n${input.observation.sanitizedHierarchySummary}`,
            },
            {
              inlineData: {
                mimeType: input.observation.screenshotMimeType,
                data: input.observation.screenshotBase64,
              },
            },
          ],
        },
      ],
    },
    adapter: useRealModel
      ? createGeminiAndGemmaAdapter()
      : {
          provider: "fixture",
          executeTurn: async ({ spec }) => ({
            content: {
              role: "model",
              parts: [
                {
                  text: `Grounded ${input.observation.elements.length} UI elements using ${spec.modelId}.`,
                },
              ],
            },
            usage: {
              inputTokens: 600,
              outputTokens: 60,
              totalTokens: 660,
            },
            finishReason: "STOP",
          }),
        },
  });

  return {
    modelCategory: routed.decision.selectedCategory,
    modelId: routed.decision.selectedSpec.modelId,
    visionVerified: routed.decision.capabilityCheckPassed,
    verificationMode: useRealModel ? "REAL" : "FIXTURE",
  };
}

export async function submitAndroidDeviceTask(input: {
  userId: string;
  projectId?: string;
  erenSessionId?: string | null;
  goal: string;
  deviceId?: string | null;
  initialAction?: AndroidActionRequest;
}): Promise<{
  task: typeof mobileAutonomyTasksTable.$inferSelect;
  observation?: AndroidObservation;
  actionResult?: AndroidActionResult;
}> {
  const device = await getUserAndroidDevice(input.userId, input.deviceId);
  if (!device) {
    throw new Error(
      "No Android device is connected via an Eren Android Device Host. Pair and connect a device first.",
    );
  }

  const now = new Date();
  const taskId = `atask-${crypto.randomUUID().slice(0, 12)}`;
  const taskRow: typeof mobileAutonomyTasksTable.$inferInsert = {
    id: taskId,
    userId: input.userId,
    projectId: input.projectId || "default",
    erenSessionId: input.erenSessionId ?? null,
    idempotencyKey: null,
    title: input.goal.slice(0, 120),
    goal: input.goal,
    status: "RUNNING",
    executionChannel: "ANDROID_DEVICE_HOST",
    capabilityId: "android_device.task",
    executionId: `exec-${crypto.randomUUID().slice(0, 8)}`,
    currentObjective: input.goal,
    currentSubtask: "Observing connected Android device",
    modelCategory: "vision",
    activeModelId: null,
    steps: [],
    currentStepIndex: 0,
    retryCount: 0,
    recoveryCount: 0,
    maxRetries: 3,
    maxRuntimeMs: 1_800_000,
    tokenBudget: 120_000,
    tokensUsed: 0,
    inputTokensUsed: 0,
    outputTokensUsed: 0,
    estimatedCostMicroUsd: 0,
    deadlineAt: new Date(now.getTime() + 30 * 60 * 1000),
    sourceSurface: "android_device_cockpit",
    selectedEnvironment: "ANDROID_DEVICE_HOST",
    environmentCapabilities: {
      deviceId: device.id,
      hostId: device.hostId,
      serial: device.serial,
      model: device.model,
    },
    approvalState: "none",
    evidenceReferences: [],
    metadata: {
      deviceId: device.id,
      hostId: device.hostId,
      serial: device.serial,
    },
    createdAt: now,
    updatedAt: now,
    startedAt: now,
  };

  await db.insert(mobileAutonomyTasksTable).values(taskRow);
  await appendTaskEvent({
    taskId,
    userId: input.userId,
    type: "task_created",
    message: `Android device task started on ${device.model} (${device.serial}).`,
    payload: { deviceId: device.id, goal: input.goal },
  });

  const obs = await observeAndroidDeviceForUser({
    userId: input.userId,
    deviceId: device.id,
    taskId,
  });
  await planAndroidStepWithErenModelRouter({
    userId: input.userId,
    taskId,
    goal: input.goal,
    observation: obs,
  });

  let actionResult: AndroidActionResult | undefined;
  if (input.initialAction) {
    actionResult = await executeAndroidDeviceAction({
      userId: input.userId,
      deviceId: device.id,
      request: {
        ...input.initialAction,
        observationId: obs.observationId,
        taskId,
      },
    });

    const nextStatus: MobileAutonomyTaskStatus = actionResult.requiresApproval
      ? "WAITING_FOR_APPROVAL"
      : actionResult.ok
        ? actionResult.verificationStatus === "REAL"
          ? "COMPLETED"
          : "VERIFYING"
        : "FAILED";

    await db
      .update(mobileAutonomyTasksTable)
      .set({
        status: nextStatus,
        currentSubtask: actionResult.requiresApproval
          ? "Waiting for explicit user approval"
          : actionResult.ok
            ? `Executed ${actionResult.action} (${actionResult.verificationStatus})`
            : actionResult.error || "Action failed",
        approvalState: actionResult.requiresApproval ? "pending" : "none",
        pendingApproval: actionResult.requiresApproval
          ? {
              approvalId: actionResult.approvalId,
              action: actionResult.action,
              reason: actionResult.error,
            }
          : null,
        verificationReport: {
          verificationStatus: actionResult.verificationStatus,
          uiDiff: actionResult.uiDiff ?? null,
        },
        resultSummary: actionResult.ok
          ? `Executed ${actionResult.action}; screen change=${actionResult.verificationStatus}`
          : actionResult.error || "Android action failed",
        error: actionResult.ok ? null : actionResult.error || null,
        updatedAt: new Date(),
        ...(nextStatus === "COMPLETED" ? { completedAt: new Date() } : {}),
      })
      .where(eq(mobileAutonomyTasksTable.id, taskId));

    await appendTaskEvent({
      taskId,
      userId: input.userId,
      type: actionResult.requiresApproval
        ? "approval_required"
        : actionResult.ok
          ? "action_verified"
          : "action_failed",
      message: actionResult.requiresApproval
        ? `Approval required (${actionResult.approvalId}) before executing sensitive action '${actionResult.action}'.`
        : actionResult.ok
          ? `Executed '${actionResult.action}' -> verification=${actionResult.verificationStatus}`
          : `Action '${actionResult.action}' failed: ${actionResult.error}`,
      payload: {
        action: actionResult.action,
        verificationStatus: actionResult.verificationStatus,
        approvalId: actionResult.approvalId ?? null,
        uiDiff: actionResult.uiDiff ?? null,
      },
    });
  }

  const [finalTask] = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(eq(mobileAutonomyTasksTable.id, taskId))
    .limit(1);

  return {
    task: finalTask!,
    observation: actionResult?.afterObservation ?? obs,
    ...(actionResult ? { actionResult } : {}),
  };
}

export async function controlAndroidTask(input: {
  userId: string;
  taskId: string;
  action: "pause" | "resume" | "cancel" | "inject_instruction";
  instruction?: string;
}): Promise<{
  task: typeof mobileAutonomyTasksTable.$inferSelect;
  injectedInstructions: string[];
}> {
  const [task] = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(
      and(
        eq(mobileAutonomyTasksTable.id, input.taskId),
        eq(mobileAutonomyTasksTable.userId, input.userId),
      ),
    )
    .limit(1);

  if (!task) {
    throw new Error(`Android task '${input.taskId}' was not found.`);
  }

  const now = new Date();
  let nextStatus: MobileAutonomyTaskStatus = task.status;
  if (input.action === "pause") nextStatus = "PAUSED";
  else if (input.action === "resume") nextStatus = "RUNNING";
  else if (input.action === "cancel") nextStatus = "CANCELLED";

  if (input.action === "inject_instruction" && input.instruction?.trim()) {
    const cur = injectedInstructionsMap.get(input.taskId) ?? [];
    cur.push(input.instruction.trim());
    injectedInstructionsMap.set(input.taskId, cur);
  }

  await db
    .update(mobileAutonomyTasksTable)
    .set({
      status: nextStatus,
      ...(input.action === "pause" ? { pausedAt: now } : {}),
      ...(input.action === "cancel" ? { completedAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(mobileAutonomyTasksTable.id, input.taskId));

  await appendTaskEvent({
    taskId: input.taskId,
    userId: input.userId,
    type: `task_${input.action}`,
    message:
      input.action === "inject_instruction"
        ? `User injected instruction: ${input.instruction}`
        : `Task transitioned to ${nextStatus} via user control (${input.action}).`,
  });

  const [updated] = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(eq(mobileAutonomyTasksTable.id, input.taskId))
    .limit(1);

  return {
    task: updated ?? task,
    injectedInstructions: injectedInstructionsMap.get(input.taskId) ?? [],
  };
}

export async function retrieveAndroidTaskEvidence(input: {
  userId: string;
  taskId: string;
}): Promise<{
  task: typeof mobileAutonomyTasksTable.$inferSelect;
  events: Array<typeof mobileAutonomyEventsTable.$inferSelect>;
  artifacts: Array<Omit<typeof mobileAutonomyArtifactsTable.$inferSelect, "rawDataBase64">>;
  approvals: Array<typeof erenActionApprovalsTable.$inferSelect>;
}> {
  const [task] = await db
    .select()
    .from(mobileAutonomyTasksTable)
    .where(
      and(
        eq(mobileAutonomyTasksTable.id, input.taskId),
        eq(mobileAutonomyTasksTable.userId, input.userId),
      ),
    )
    .limit(1);
  if (!task) {
    throw new Error(`Android task '${input.taskId}' was not found.`);
  }

  const [events, artifacts, approvals] = await Promise.all([
    db
      .select()
      .from(mobileAutonomyEventsTable)
      .where(eq(mobileAutonomyEventsTable.taskId, input.taskId))
      .orderBy(asc(mobileAutonomyEventsTable.sequence)),
    db
      .select()
      .from(mobileAutonomyArtifactsTable)
      .where(eq(mobileAutonomyArtifactsTable.taskId, input.taskId))
      .orderBy(desc(mobileAutonomyArtifactsTable.createdAt)),
    db
      .select()
      .from(erenActionApprovalsTable)
      .where(eq(erenActionApprovalsTable.taskId, input.taskId))
      .orderBy(desc(erenActionApprovalsTable.createdAt)),
  ]);

  return {
    task,
    events,
    artifacts: artifacts.map(({ rawDataBase64: _raw, ...rest }) => rest),
    approvals,
  };
}
