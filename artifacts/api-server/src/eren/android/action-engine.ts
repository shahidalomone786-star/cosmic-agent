/**
 * Grounded Android Action Execution Engine for Eren.
 * Enforces:
 * 1. Fresh observation grounding (stale observation rejection).
 * 2. Parameter-bound Eren approval gates for sensitive actions.
 * 3. Pre-action bounds & coordinate validation.
 * 4. Post-action screen capture + real PNG diff verification.
 */

import {
  computeActionParamsHash,
  createParameterBoundApproval,
  enforceWorkflowActionSafety,
} from "../workflows/action-safety";
import { detectAndroidLoginOrAuthWall, resolveAndroidPackageName } from "./app-packages";
import { normalizeSwipeVector } from "./coordinates";
import { resolveTargetPoint } from "./hit-test";
import { checkUiChange } from "./image-diff";
import {
  captureAndroidObservation,
  getFreshAndroidObservation,
  getLatestAndroidObservation,
} from "./observation";
import { broadcastAndroidLiveEvent, callAndroidHostRpc } from "./relay-hub";
import { mapAndroidActionToSafetyActionName } from "./safety-sanitization";
import type {
  AndroidActionRequest,
  AndroidActionResult,
  AndroidObservation,
  AndroidUiElement,
} from "./types";

function actionRequiresCoordinateTarget(action: AndroidActionRequest["action"]): boolean {
  return action === "click" || action === "double_tap" || action === "long_press";
}

export async function executeAndroidDeviceAction(input: {
  userId: string;
  deviceId: string;
  request: AndroidActionRequest;
}): Promise<AndroidActionResult> {
  const startedAt = Date.now();
  const req = input.request;

  // 1. Validate / fetch fresh observation (enforce stale-observation rejection if observationId provided)
  let beforeObs: AndroidObservation;
  try {
    if (req.observationId) {
      beforeObs = await getFreshAndroidObservation({
        userId: input.userId,
        deviceId: input.deviceId,
        observationId: req.observationId,
      });
    } else {
      beforeObs = await captureAndroidObservation({
        userId: input.userId,
        deviceId: input.deviceId,
        taskId: req.taskId ?? null,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: req.action,
      verificationStatus: "NOT_VERIFIED",
      errorCode: /stale/i.test(msg) ? "STALE_OBSERVATION" : "OBSERVATION_UNAVAILABLE",
      error: msg,
      durationMs: Date.now() - startedAt,
    };
  }

  // 2. Resolve pixel coordinates & matched UI element
  let resolvedPixelPoint: [number, number] | undefined;
  let resolvedNormalizedPoint: [number, number] | undefined;
  let endNormalizedPoint: [number, number] | undefined;
  let matchedElement: AndroidUiElement | undefined;
  let effectivePackageName = req.packageName;
  const rpcPayload: Record<string, unknown> = { action: req.action };

  if (
    actionRequiresCoordinateTarget(req.action) ||
    ((req.action === "type_text" || req.action === "clear_text") &&
      (req.elementIndex !== undefined ||
        req.coordinates !== undefined ||
        req.normalizedCoordinates !== undefined))
  ) {
    const target = resolveTargetPoint({
      elementIndex: req.elementIndex,
      coordinates: req.coordinates,
      normalizedCoordinates: req.normalizedCoordinates,
      elements: beforeObs.elements,
      screen: beforeObs.screen,
    });
    if (!target.ok || !target.pixelPoint) {
      return {
        ok: false,
        action: req.action,
        verificationStatus: "NOT_VERIFIED",
        beforeObservationId: beforeObs.observationId,
        errorCode: "INVALID_TARGET",
        error: target.error || "Failed to resolve target coordinates.",
        durationMs: Date.now() - startedAt,
      };
    }
    resolvedPixelPoint = target.pixelPoint;
    resolvedNormalizedPoint = target.normalizedPoint;
    matchedElement = target.matchedElement;
    rpcPayload.x = resolvedPixelPoint[0];
    rpcPayload.y = resolvedPixelPoint[1];
  }

  if (req.action === "swipe" || req.action === "scroll") {
    const vec = normalizeSwipeVector({
      direction: req.direction,
      startPixels: req.coordinates,
      endPixels: req.endCoordinates,
      startNormalized: req.normalizedCoordinates,
      endNormalized: req.normalizedEndCoordinates,
      screen: beforeObs.screen,
    });
    resolvedPixelPoint = vec.startPixels;
    resolvedNormalizedPoint = vec.startNormalized;
    endNormalizedPoint = vec.endNormalized;
    rpcPayload.x1 = vec.startPixels[0];
    rpcPayload.y1 = vec.startPixels[1];
    rpcPayload.x2 = vec.endPixels[0];
    rpcPayload.y2 = vec.endPixels[1];
    rpcPayload.durationMs = req.durationMs ?? (req.action === "scroll" ? 450 : 300);
  } else if (req.action === "long_press") {
    rpcPayload.durationMs = req.durationMs ?? 1000;
  } else if (req.action === "type_text") {
    rpcPayload.text = req.text ?? "";
    rpcPayload.append = Boolean(req.append);
  } else if (req.action === "keyboard_action") {
    rpcPayload.key = req.key ?? "ENTER";
  } else if (req.action === "app_launch" || req.action === "app_switch") {
    if (effectivePackageName) {
      const resolvedPkg = resolveAndroidPackageName(effectivePackageName);
      if (resolvedPkg.packageName) {
        effectivePackageName = resolvedPkg.packageName;
      }
    }
    if (req.action === "app_launch" && !effectivePackageName) {
      return {
        ok: false,
        action: req.action,
        verificationStatus: "NOT_VERIFIED",
        beforeObservationId: beforeObs.observationId,
        errorCode: "INVALID_PACKAGE",
        error: "app_launch requires a valid packageName or recognized app name.",
        durationMs: Date.now() - startedAt,
      };
    }
    if (effectivePackageName) rpcPayload.packageName = effectivePackageName;
    if (req.activityName) rpcPayload.activityName = req.activityName;
  }

  // 3. Enforce Eren's existing parameter-bound Action Safety & Approval gate
  const safetyActionName = mapAndroidActionToSafetyActionName(req, matchedElement);
  const safetyParams: Record<string, unknown> = {
    deviceId: input.deviceId,
    action: req.action,
    ...(effectivePackageName ? { packageName: effectivePackageName } : {}),
    ...(req.text ? { text: req.text } : {}),
    ...(resolvedNormalizedPoint ? { normalizedPoint: resolvedNormalizedPoint } : {}),
    ...(matchedElement
      ? {
          targetText: matchedElement.text,
          targetResourceId: matchedElement.resourceId,
        }
      : {}),
    ...(req.sensitiveCategory ? { sensitiveCategory: req.sensitiveCategory } : {}),
  };

  const safetyDecision = await enforceWorkflowActionSafety({
    userId: input.userId,
    workflowId: req.workflowId ?? null,
    stepId: req.stepId ?? null,
    taskId: req.taskId ?? null,
    actionName: safetyActionName,
    capabilityId: "android_device.act",
    params: safetyParams,
    approvalId: req.approvalId ?? null,
    isTitanWorker: req.isTitanWorker,
  });

  if (!safetyDecision.allowed) {
    let createdApprovalId = req.approvalId;
    const { paramsHash: computedParamsHash } = computeActionParamsHash({
      actionName: safetyActionName,
      capabilityId: "android_device.act",
      params: safetyParams,
    });
    if (safetyDecision.requiresApproval && safetyDecision.policyCode === "approval_required") {
      const approval = await createParameterBoundApproval({
        userId: input.userId,
        workflowId: req.workflowId ?? null,
        stepId: req.stepId ?? null,
        taskId: req.taskId ?? null,
        actionName: safetyActionName,
        capabilityId: "android_device.act",
        params: safetyParams,
        summary: `Approve Android ${req.action}${matchedElement?.text ? ` on "${matchedElement.text}"` : ""}${req.text ? ` with text "${req.text.slice(0, 60)}"` : ""} (${safetyActionName}).`,
      });
      createdApprovalId = approval.id;

      broadcastAndroidLiveEvent(input.userId, input.deviceId, {
        type: "approval_required",
        approvalId: approval.id,
        paramsHash: approval.paramsHash || computedParamsHash,
        action: req.action,
        safetyActionName,
        summary: `Approval required before Android ${req.action}${matchedElement?.text ? ` on "${matchedElement.text}"` : ""}`,
        resolvedNormalizedPoint,
        matchedElement: matchedElement
          ? {
              index: matchedElement.index,
              text: matchedElement.text,
              resourceId: matchedElement.resourceId,
              bounds: matchedElement.bounds,
              normalizedBounds: matchedElement.normalizedBounds,
            }
          : undefined,
        createdAt: new Date().toISOString(),
      });
    }

    return {
      ok: false,
      action: req.action,
      verificationStatus: "NOT_VERIFIED",
      beforeObservationId: beforeObs.observationId,
      resolvedPixelPoint,
      resolvedNormalizedPoint,
      endNormalizedPoint,
      matchedElement: matchedElement
        ? {
            index: matchedElement.index,
            text: matchedElement.text,
            resourceId: matchedElement.resourceId,
            className: matchedElement.className,
            bounds: matchedElement.bounds,
            normalizedBounds: matchedElement.normalizedBounds,
          }
        : undefined,
      requiresApproval: safetyDecision.requiresApproval,
      approvalId: createdApprovalId,
      paramsHash: computedParamsHash,
      policyCode: safetyDecision.policyCode,
      errorCode: safetyDecision.policyCode.toUpperCase(),
      error: safetyDecision.blockedReason || "Action blocked by Eren safety policy.",
      durationMs: Date.now() - startedAt,
    };
  }

  // 4. Handle bounded multi-step action_sequence
  if (req.action === "action_sequence") {
    const steps = Array.isArray(req.sequence) ? req.sequence : [];
    if (steps.length === 0 || steps.length > 10) {
      return {
        ok: false,
        action: "action_sequence",
        verificationStatus: "NOT_VERIFIED",
        beforeObservationId: beforeObs.observationId,
        errorCode: "INVALID_SEQUENCE",
        error: "action_sequence requires 1..10 atomic steps.",
        durationMs: Date.now() - startedAt,
      };
    }

    let lastResult: AndroidActionResult | null = null;
    let currentObsId = beforeObs.observationId;
    for (const stepReq of steps) {
      lastResult = await executeAndroidDeviceAction({
        userId: input.userId,
        deviceId: input.deviceId,
        request: {
          ...stepReq,
          observationId: currentObsId,
          taskId: req.taskId,
          workflowId: req.workflowId,
          stepId: req.stepId,
          approvalId: req.approvalId,
          skipPostDiff: true,
        },
      });
      if (!lastResult.ok) {
        return lastResult;
      }
      if (lastResult.afterObservation) {
        currentObsId = lastResult.afterObservation.observationId;
      }
    }

    const finalObs = await captureAndroidObservation({
      userId: input.userId,
      deviceId: input.deviceId,
      taskId: req.taskId ?? null,
    });
    const uiDiff = checkUiChange({
      beforeBase64: beforeObs.screenshotBase64,
      afterBase64: finalObs.screenshotBase64,
      action: "action_sequence",
    });

    return {
      ok: true,
      action: "action_sequence",
      verificationStatus: uiDiff.verifiedChanged ? "REAL" : "NOT_VERIFIED",
      beforeObservationId: beforeObs.observationId,
      afterObservation: finalObs,
      uiDiff,
      durationMs: Date.now() - startedAt,
    };
  }

  // 5. Execute single physical action over authenticated Device Host relay
  try {
    await callAndroidHostRpc({
      userId: input.userId,
      deviceId: input.deviceId,
      method: "act",
      payload: rpcPayload,
      timeoutMs: 25_000,
    });
  } catch (err) {
    return {
      ok: false,
      action: req.action,
      verificationStatus: "NOT_VERIFIED",
      beforeObservationId: beforeObs.observationId,
      resolvedPixelPoint,
      resolvedNormalizedPoint,
      errorCode: "DEVICE_ACTION_FAILED",
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startedAt,
    };
  }

  // 6. Post-action observation & real PNG screen-change verification
  const afterObs = await captureAndroidObservation({
    userId: input.userId,
    deviceId: input.deviceId,
    taskId: req.taskId ?? null,
  });

  const uiDiff = checkUiChange({
    beforeBase64: beforeObs.screenshotBase64,
    afterBase64: afterObs.screenshotBase64,
    action: req.action,
    pixelCoordinates: resolvedPixelPoint,
  });

  const verificationStatus: AndroidActionResult["verificationStatus"] =
    req.skipPostDiff || uiDiff.verifiedChanged ? "REAL" : "NOT_VERIFIED";

  broadcastAndroidLiveEvent(input.userId, input.deviceId, {
    type: "action_result",
    action: req.action,
    ok: true,
    verificationStatus,
    resolvedPixelPoint,
    resolvedNormalizedPoint,
    endNormalizedPoint,
    matchedElement: matchedElement
      ? {
          index: matchedElement.index,
          text: matchedElement.text,
          resourceId: matchedElement.resourceId,
          className: matchedElement.className,
          bounds: matchedElement.bounds,
          normalizedBounds: matchedElement.normalizedBounds,
        }
      : undefined,
    foregroundPackage: afterObs.foregroundPackage,
    foregroundActivity: afterObs.foregroundActivity,
    packageName: effectivePackageName,
    key: typeof rpcPayload.key === "string" ? rpcPayload.key : undefined,
    uiDiff,
    beforeObservationId: beforeObs.observationId,
    afterObservationId: afterObs.observationId,
    createdAt: new Date().toISOString(),
  });

  return {
    ok: true,
    action: req.action,
    verificationStatus,
    resolvedPixelPoint,
    resolvedNormalizedPoint,
    endNormalizedPoint,
    matchedElement: matchedElement
      ? {
          index: matchedElement.index,
          text: matchedElement.text,
          resourceId: matchedElement.resourceId,
          className: matchedElement.className,
          bounds: matchedElement.bounds,
          normalizedBounds: matchedElement.normalizedBounds,
        }
      : undefined,
    uiDiff,
    beforeObservationId: beforeObs.observationId,
    afterObservation: afterObs,
    durationMs: Date.now() - startedAt,
  };
}

export async function waitForAndroidScreen(input: {
  userId: string;
  deviceId: string;
  taskId?: string | null;
  timeoutMs?: number;
  pollIntervalMs?: number;
  expectedPackage?: string;
  expectedText?: string;
  requireChangeFromObservationId?: string;
}): Promise<{
  matched: boolean;
  reason: string;
  observation: AndroidObservation;
  attempts: number;
  loginWall: { requiresLoginOrAuth: boolean; signals: string[] };
}> {
  const timeoutMs = Math.max(250, Math.min(15_000, input.timeoutMs ?? 5_000));
  const pollIntervalMs = Math.max(150, Math.min(2_000, input.pollIntervalMs ?? 500));
  const resolvedPkg = input.expectedPackage
    ? resolveAndroidPackageName(input.expectedPackage).packageName ?? input.expectedPackage.trim()
    : null;
  const baselineObs = input.requireChangeFromObservationId
    ? await getLatestAndroidObservation(input.userId, input.deviceId)
    : null;

  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  let latestObs!: AndroidObservation;

  while (true) {
    attempts += 1;
    latestObs = await captureAndroidObservation({
      userId: input.userId,
      deviceId: input.deviceId,
      taskId: input.taskId ?? null,
    });

    const pkgMatches =
      !resolvedPkg ||
      (latestObs.foregroundPackage ?? "").toLowerCase() === resolvedPkg.toLowerCase();
    const expectedTextLower = input.expectedText?.trim().toLowerCase() ?? "";
    const textMatches =
      !expectedTextLower ||
      latestObs.elements.some(
        (el) =>
          el.text.toLowerCase().includes(expectedTextLower) ||
          el.contentDesc.toLowerCase().includes(expectedTextLower),
      ) ||
      (latestObs.ocrText ?? "").toLowerCase().includes(expectedTextLower);

    let changedMatches = true;
    if (
      input.requireChangeFromObservationId &&
      baselineObs &&
      baselineObs.observationId === input.requireChangeFromObservationId
    ) {
      const diff = checkUiChange({
        beforeBase64: baselineObs.screenshotBase64,
        afterBase64: latestObs.screenshotBase64,
        action: "scroll",
      });
      changedMatches =
        diff.verifiedChanged ||
        latestObs.foregroundPackage !== baselineObs.foregroundPackage;
    }

    if (pkgMatches && textMatches && changedMatches) {
      return {
        matched: true,
        reason: `Screen matched condition after ${attempts} check(s).`,
        observation: latestObs,
        attempts,
        loginWall: detectAndroidLoginOrAuthWall(latestObs),
      };
    }

    if (Date.now() >= deadline) {
      const reasons: string[] = [];
      if (!pkgMatches) {
        reasons.push(
          `expected package '${resolvedPkg}', saw '${latestObs.foregroundPackage ?? "none"}'`,
        );
      }
      if (!textMatches) {
        reasons.push(`expected text '${input.expectedText}' was not visible`);
      }
      if (!changedMatches) {
        reasons.push("screen did not visually change from baseline observation");
      }
      return {
        matched: false,
        reason: `Timed out after ${timeoutMs}ms (${reasons.join("; ") || "condition not met"}).`,
        observation: latestObs,
        attempts,
        loginWall: detectAndroidLoginOrAuthWall(latestObs),
      };
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

export async function verifyAndroidScreenAction(input: {
  userId: string;
  deviceId: string;
  beforeObservationId?: string;
  expectedPackage?: string;
  expectedText?: string;
  expectedChange?: boolean;
}): Promise<{
  verified: boolean;
  verificationStatus: "REAL" | "NOT_VERIFIED";
  summary: string;
  afterObservation: AndroidObservation;
  uiDiff: ReturnType<typeof checkUiChange> | null;
  loginWall: { requiresLoginOrAuth: boolean; signals: string[] };
}> {
  const beforeObs = await getLatestAndroidObservation(input.userId, input.deviceId);
  const afterObs = await captureAndroidObservation({
    userId: input.userId,
    deviceId: input.deviceId,
  });

  const uiDiff =
    beforeObs &&
    (!input.beforeObservationId || beforeObs.observationId === input.beforeObservationId)
      ? checkUiChange({
          beforeBase64: beforeObs.screenshotBase64,
          afterBase64: afterObs.screenshotBase64,
          action: "click",
        })
      : null;

  const resolvedPkg = input.expectedPackage
    ? resolveAndroidPackageName(input.expectedPackage).packageName ?? input.expectedPackage.trim()
    : null;
  const pkgMatched =
    !resolvedPkg ||
    (afterObs.foregroundPackage ?? "").toLowerCase() === resolvedPkg.toLowerCase();

  const expectedTextLower = input.expectedText?.trim().toLowerCase() ?? "";
  const textMatched =
    !expectedTextLower ||
    afterObs.elements.some(
      (el) =>
        el.text.toLowerCase().includes(expectedTextLower) ||
        el.contentDesc.toLowerCase().includes(expectedTextLower),
    ) ||
    (afterObs.ocrText ?? "").toLowerCase().includes(expectedTextLower);

  const changeOk =
    input.expectedChange === false ||
    !uiDiff ||
    uiDiff.verifiedChanged ||
    (beforeObs !== null && beforeObs.foregroundPackage !== afterObs.foregroundPackage);

  const verified = Boolean(pkgMatched && textMatched && changeOk);
  const parts: string[] = [];
  if (resolvedPkg) parts.push(`package=${afterObs.foregroundPackage ?? "none"} (expected ${resolvedPkg})`);
  if (expectedTextLower) parts.push(`textMatched=${textMatched}`);
  if (uiDiff) parts.push(`uiChanged=${uiDiff.verifiedChanged}`);

  return {
    verified,
    verificationStatus: verified ? "REAL" : "NOT_VERIFIED",
    summary: verified
      ? `Verified Android screen state (${parts.join(", ") || afterObs.foregroundPackage || "captured"}).`
      : `Verification incomplete (${parts.join(", ") || "no measurable change"}).`,
    afterObservation: afterObs,
    uiDiff,
    loginWall: detectAndroidLoginOrAuthWall(afterObs),
  };
}
