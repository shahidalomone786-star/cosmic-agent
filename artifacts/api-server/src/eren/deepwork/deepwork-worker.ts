import { randomUUID } from "node:crypto";
import { and, db, eq, erenBackgroundRunsTable } from "@workspace/db";
import { logger } from "../../lib/logger";
import { redactSecrets, redactSecretsInObject } from "../../lib/redact-secrets";
import { validateToolCallExecutionArgs } from "../../ai/tool-calling-compatibility";
import { resolveWorkspaceAccess } from "../../ruflo/phase13-governance";
import type { GeminiContent } from "../eren-types";
import {
  executeDeepWorkTool,
  getAllowedDeepWorkDeclarations,
} from "./deepwork-capability-access";
import {
  getLatestDeepWorkCheckpoint,
  saveDeepWorkCheckpoint,
} from "./deepwork-checkpoint";
import { commitDeepWorkCompletionWithOutbox } from "./deepwork-completion";
import { assembleDeepWorkExecutionContext } from "./deepwork-context";
import { processPendingDeepWorkContinuations } from "./deepwork-continuation";
import {
  beginDeepWorkStep,
  completeDeepWorkStep,
  failDeepWorkStep,
} from "./deepwork-journal";
import {
  claimDeepWorkRunById,
  claimNextDeepWorkRun,
  heartbeatDeepWorkWorker,
  registerDeepWorkWorker,
  releaseDeepWorkRunLease,
  renewDeepWorkRunLease,
  sweepExpiredDeepWorkLeases,
} from "./deepwork-lease";
import {
  applyUsageDelta,
  boundDeepWorkToolResult,
  classifyDeepWorkProviderError,
  compactDeepWorkContents,
  executeDeepWorkModelTurn,
  validateModelCapabilitiesForDeepWork,
} from "./deepwork-model-session";
import { appendDeepWorkEvent } from "./deepwork-progress";
import {
  getDeepWorkRunByIdInternal,
  registerDeepWorkAbortHandler,
} from "./deepwork-queue";
import { parseStructuredReportFromText } from "./deepwork-report";
import {
  DEEPWORK_DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEEPWORK_DEFAULT_LEASE_TTL_MS,
  DeepWorkLeaseLostError,
  DeepWorkRunCancelledError,
  buildDeepWorkLogContext,
  isTerminalDeepWorkStatus,
  type DeepWorkCheckpointPayload,
  type DeepWorkFinding,
  type DeepWorkRunRecord,
  type DeepWorkSourceCitation,
  type DeepWorkWorkerDependencies,
} from "./deepwork-types";

export interface DeepWorkWorkerConfig {
  workerId?: string;
  pollIntervalMs?: number;
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  maxConcurrency?: number;
  shutdownDrainTimeoutMs?: number;
  rateLimitBaseDelayMs?: number;
  transientRetryBaseDelayMs?: number;
  deps?: DeepWorkWorkerDependencies;
}

export interface DeepWorkWorkerHealthSnapshot {
  running: boolean;
  stopping: boolean;
  workerId: string | null;
  activeRunCount: number;
  maxConcurrency: number;
  tickInFlight: boolean;
  lastTickAt: string | null;
  lastSweepAt: string | null;
}

const MAX_FINDINGS_DRAFT = 200;
const MAX_SOURCES_DRAFT = 200;
const MAX_UNRESOLVED_ERRORS = 50;

function capArrayTail<T>(arr: T[], max: number): T[] {
  return arr.length <= max ? arr : arr.slice(arr.length - max);
}

interface ActiveRunMeta {
  leaseGeneration: number;
  abortReason?: "shutdown" | "lease_lost" | "user_signal";
}

export class DeepWorkBackgroundWorker {
  readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxConcurrency: number;
  private readonly shutdownDrainTimeoutMs: number;
  private readonly rateLimitBaseDelayMs: number;
  private readonly transientRetryBaseDelayMs: number;
  private readonly deps: DeepWorkWorkerDependencies;
  private started = false;
  private stopping = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private lastSweepAt = 0;
  private lastTickAt = 0;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeRunPromises = new Map<string, Promise<void>>();
  private readonly activeRunMeta = new Map<string, ActiveRunMeta>();

  constructor(config?: DeepWorkWorkerConfig) {
    this.workerId = config?.workerId ?? `deepwork-worker-${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = Math.max(50, config?.pollIntervalMs ?? 2_000);
    this.leaseTtlMs = Math.max(5_000, config?.leaseTtlMs ?? DEEPWORK_DEFAULT_LEASE_TTL_MS);
    this.heartbeatIntervalMs = Math.max(
      1_000,
      config?.heartbeatIntervalMs ?? DEEPWORK_DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.maxConcurrency = Math.max(1, Math.min(8, config?.maxConcurrency ?? 3));
    this.shutdownDrainTimeoutMs = Math.max(
      200,
      config?.shutdownDrainTimeoutMs ?? 1_500,
    );
    this.rateLimitBaseDelayMs = Math.max(50, config?.rateLimitBaseDelayMs ?? 2_000);
    this.transientRetryBaseDelayMs = Math.max(
      50,
      config?.transientRetryBaseDelayMs ?? 1_500,
    );
    this.deps = config?.deps ?? {};
  }

  getHealthSnapshot(): DeepWorkWorkerHealthSnapshot {
    return {
      running: this.started && !this.stopping,
      stopping: this.stopping,
      workerId: this.workerId,
      activeRunCount: this.activeControllers.size,
      maxConcurrency: this.maxConcurrency,
      tickInFlight: this.tickInFlight,
      lastTickAt: this.lastTickAt > 0 ? new Date(this.lastTickAt).toISOString() : null,
      lastSweepAt: this.lastSweepAt > 0 ? new Date(this.lastSweepAt).toISOString() : null,
    };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    await registerDeepWorkWorker({
      workerId: this.workerId,
      maxConcurrency: this.maxConcurrency,
      metadata: {
        pid: process.pid,
        startedAt: new Date().toISOString(),
      },
    }).catch((err) => {
      logger.warn({ err, workerId: this.workerId }, "Failed to register DeepWork worker lease");
    });

    this.tickTimer = setInterval(() => {
      void this.tickOnce().catch((err) => {
        logger.warn({ err, workerId: this.workerId }, "DeepWork worker tick failed");
      });
    }, this.pollIntervalMs);
    this.tickTimer.unref?.();
    void this.tickOnce().catch((err) => {
      logger.warn({ err, workerId: this.workerId }, "Initial DeepWork worker tick failed");
    });
  }

  async stop(): Promise<void> {
    if (this.stopping && !this.started) {
      await Promise.allSettled(Array.from(this.activeRunPromises.values()));
      return;
    }

    this.stopping = true;
    this.started = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }

    await heartbeatDeepWorkWorker({
      workerId: this.workerId,
      activeRunCount: this.activeControllers.size,
      status: "draining",
    }).catch(() => undefined);

    for (const [runId, controller] of this.activeControllers.entries()) {
      const meta = this.activeRunMeta.get(runId);
      if (meta && !meta.abortReason) {
        meta.abortReason = "shutdown";
      }
      controller.abort(new Error("worker_shutdown"));
    }

    const activePromises = Array.from(this.activeRunPromises.values());
    if (activePromises.length > 0) {
      let drainTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(activePromises),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, this.shutdownDrainTimeoutMs);
          drainTimer.unref?.();
        }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
    }

    await heartbeatDeepWorkWorker({
      workerId: this.workerId,
      activeRunCount: 0,
      status: "offline",
    }).catch(() => undefined);
  }

  async tickOnce(): Promise<void> {
    if (this.stopping || this.tickInFlight) return;
    this.tickInFlight = true;
    this.lastTickAt = Date.now();
    try {
      const now = Date.now();
      if (now - this.lastSweepAt >= 15_000) {
        this.lastSweepAt = now;
        await sweepExpiredDeepWorkLeases().catch((err) => {
          logger.warn({ err, workerId: this.workerId }, "Expired lease sweep error");
        });
      }

      await heartbeatDeepWorkWorker({
        workerId: this.workerId,
        activeRunCount: this.activeControllers.size,
      }).catch(() => undefined);

      // Process any pending outbox continuations promptly
      await processPendingDeepWorkContinuations({
        workerId: this.workerId,
        maxBatch: 5,
        deps: this.deps,
      }).catch((err) => {
        logger.warn({ err, workerId: this.workerId }, "Continuation batch processing error");
      });

      while (!this.stopping && this.activeControllers.size < this.maxConcurrency) {
        const nextRun = await claimNextDeepWorkRun({
          workerId: this.workerId,
          leaseTtlMs: this.leaseTtlMs,
        });
        if (!nextRun) break;
        const controller = new AbortController();
        this.activeControllers.set(nextRun.id, controller);
        this.activeRunMeta.set(nextRun.id, {
          leaseGeneration: nextRun.leaseGeneration,
        });

        const runPromise = this.executeRun(nextRun, controller)
          .catch((err) => {
            logger.error(
              {
                err,
                ...buildDeepWorkLogContext({
                  userId: nextRun.userId,
                  backgroundTaskId: nextRun.id,
                  workerId: this.workerId,
                  leaseGeneration: nextRun.leaseGeneration,
                }),
              },
              "Unhandled exception in DeepWork background run execution",
            );
          })
          .finally(() => {
            this.activeControllers.delete(nextRun.id);
            this.activeRunPromises.delete(nextRun.id);
            this.activeRunMeta.delete(nextRun.id);
          });

        this.activeRunPromises.set(nextRun.id, runPromise);
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Synchronously claims and executes a specific run (useful in tests and single-run workers).
   */
  async processRunById(runId: string): Promise<DeepWorkRunRecord | null> {
    if (this.stopping) return null;
    const claimed = await claimDeepWorkRunById({
      runId,
      workerId: this.workerId,
      leaseTtlMs: this.leaseTtlMs,
    });
    if (!claimed) return null;

    const controller = new AbortController();
    this.activeControllers.set(claimed.id, controller);
    this.activeRunMeta.set(claimed.id, {
      leaseGeneration: claimed.leaseGeneration,
    });

    const runPromise = this.executeRun(claimed, controller).finally(() => {
      this.activeControllers.delete(claimed.id);
      this.activeRunPromises.delete(claimed.id);
      this.activeRunMeta.delete(claimed.id);
    });
    this.activeRunPromises.set(claimed.id, runPromise);

    await runPromise;

    if (!this.stopping) {
      await processPendingDeepWorkContinuations({
        workerId: this.workerId,
        maxBatch: 5,
        deps: this.deps,
      });
    }
    return getDeepWorkRunByIdInternal(runId);
  }

  private async updateRunFenced(
    runId: string,
    leaseGen: number,
    setValues: Record<string, unknown>,
  ): Promise<DeepWorkRunRecord> {
    const [updated] = await db
      .update(erenBackgroundRunsTable)
      .set({
        ...setValues,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(erenBackgroundRunsTable.id, runId),
          eq(erenBackgroundRunsTable.leaseOwner, this.workerId),
          eq(erenBackgroundRunsTable.leaseGeneration, leaseGen),
          eq(erenBackgroundRunsTable.status, "running"),
        ),
      )
      .returning();

    if (!updated) {
      throw new DeepWorkLeaseLostError(
        `Fenced DB update rejected for run '${runId}' (worker=${this.workerId}, gen=${leaseGen}).`,
      );
    }
    return updated as unknown as DeepWorkRunRecord;
  }

  private async executeRun(
    initialRun: DeepWorkRunRecord,
    controller: AbortController,
  ): Promise<void> {
    let run = initialRun;
    const leaseGen = initialRun.leaseGeneration;
    const signal = controller.signal;
    const runStartMs = run.startedAt ? new Date(run.startedAt).getTime() : Date.now();
    const readSet = new Set<string>();

    const unregisterAbort = registerDeepWorkAbortHandler(run.id, (reason) => {
      const meta = this.activeRunMeta.get(run.id);
      if (meta && !meta.abortReason) {
        meta.abortReason = "user_signal";
      }
      controller.abort(new Error(`deepwork_aborted:${reason}`));
    });

    const leaseIntervalMs = Math.max(
      1_000,
      Math.min(this.heartbeatIntervalMs, Math.floor(this.leaseTtlMs / 2)),
    );
    const leaseTimer = setInterval(() => {
      if (signal.aborted) return;
      void renewDeepWorkRunLease({
        runId: run.id,
        workerId: this.workerId,
        leaseGeneration: leaseGen,
        leaseTtlMs: this.leaseTtlMs,
      })
        .then((renewed) => {
          if (!renewed && !signal.aborted) {
            const meta = this.activeRunMeta.get(run.id);
            if (meta && !meta.abortReason) {
              meta.abortReason = "lease_lost";
            }
            controller.abort(
              new DeepWorkLeaseLostError(
                `Lease renewal rejected for run '${run.id}' (worker=${this.workerId}, gen=${leaseGen}).`,
              ),
            );
          }
        })
        .catch(() => undefined);
    }, leaseIntervalMs);
    leaseTimer.unref?.();

    let turn = 0;
    let stepsCompleted = 0;
    let contents: GeminiContent[] = [];
    let findingsDraft: DeepWorkFinding[] = [];
    let sourcesDraft: DeepWorkSourceCitation[] = [];
    const workspaceLocations = new Set<string>();
    const changedFiles = new Set<string>();
    let unresolvedErrors: string[] = [];
    let compactedOnError = false;

    try {
      const workspaceAccess = await resolveWorkspaceAccess(run.userId, run.workspaceId);
      const workspaceOwnerId = workspaceAccess?.ownerId ?? run.userId;

      // Validate inherited model capability requirements upfront
      const capCheck = validateModelCapabilitiesForDeepWork(run.modelSnapshotJson, {
        requiresVision: run.capabilityGrantJson.requiresVision,
        requiresTools: false,
      });
      if (!capCheck.ok) {
        await commitDeepWorkCompletionWithOutbox({
          run,
          terminalStatus: "failed",
          summary: capCheck.reason,
          findings: [],
          sources: [],
          workspaceLocations: [],
          changedFiles: [],
          unresolvedErrors: [capCheck.reason],
          recommendedNextSteps: [
            "Switch the Cosmic Agent model selector to a model supporting the required capability and re-run.",
          ],
          expectedLeaseOwner: this.workerId,
          expectedLeaseGeneration: leaseGen,
        });
        return;
      }

      const latestCheckpoint = await getLatestDeepWorkCheckpoint(run.id);
      const contextBundle = await assembleDeepWorkExecutionContext({
        run,
        workspaceOwnerId,
      });

      turn = latestCheckpoint?.stateJson.turn ?? 0;
      stepsCompleted = latestCheckpoint?.stateJson.stepsCompleted ?? 0;
      contents =
        latestCheckpoint?.stateJson.contents && latestCheckpoint.stateJson.contents.length > 0
          ? [...latestCheckpoint.stateJson.contents]
          : [{ role: "user", parts: [{ text: contextBundle.initialPrompt }] }];
      findingsDraft = capArrayTail(
        [...(latestCheckpoint?.stateJson.findingsDraft ?? [])],
        MAX_FINDINGS_DRAFT,
      );
      sourcesDraft = capArrayTail(
        [...(latestCheckpoint?.stateJson.sourcesDraft ?? [])],
        MAX_SOURCES_DRAFT,
      );
      for (const loc of latestCheckpoint?.stateJson.workspaceLocations ?? []) {
        workspaceLocations.add(loc);
      }
      for (const loc of contextBundle.inspectedContextFiles) {
        workspaceLocations.add(loc);
      }
      for (const cf of latestCheckpoint?.stateJson.changedFiles ?? []) {
        changedFiles.add(cf);
      }
      unresolvedErrors = capArrayTail(
        [...(latestCheckpoint?.stateJson.unresolvedErrors ?? [])],
        MAX_UNRESOLVED_ERRORS,
      );

      await appendDeepWorkEvent({
        runId: run.id,
        userId: run.userId,
        type: latestCheckpoint ? "deepwork_resumed_from_checkpoint" : "deepwork_started",
        stage: latestCheckpoint ? "resuming" : "executing",
        message: latestCheckpoint
          ? `Resuming DeepWork run from checkpoint #${latestCheckpoint.sequence} (turn ${turn}).`
          : `Started DeepWork execution on ${run.modelSnapshotJson.modelDisplayName}.`,
        payload: {
          workerId: this.workerId,
          leaseGeneration: leaseGen,
          checkpointSeq: latestCheckpoint?.sequence ?? 0,
          modelId: run.modelSnapshotJson.modelId,
        },
        liveStatus: "running",
      });

      const declarations = getAllowedDeepWorkDeclarations(run);
      const tools = declarations.length > 0 ? [{ functionDeclarations: declarations }] : [];
      let pendingApprovalHandled = false;
      let consecutiveEmptyResponses = 0;

      while (!signal.aborted) {
        // Re-read authoritative DB status and lease fencing on every turn
        const latestDbRun = await getDeepWorkRunByIdInternal(run.id);
        if (!latestDbRun) {
          throw new DeepWorkLeaseLostError(`Run '${run.id}' disappeared during execution.`);
        }
        run = latestDbRun;

        if (run.status === "cancelled") {
          throw new DeepWorkRunCancelledError();
        }
        if (run.status === "paused" || isTerminalDeepWorkStatus(run.status)) {
          return;
        }
        if (
          run.status !== "running" ||
          run.leaseOwner !== this.workerId ||
          (run.leaseGeneration ?? 0) !== leaseGen
        ) {
          throw new DeepWorkLeaseLostError(
            `Run '${run.id}' lease mismatch at turn start (owner=${run.leaseOwner ?? "none"}, gen=${run.leaseGeneration ?? 0}, expectedWorker=${this.workerId}, expectedGen=${leaseGen}).`,
          );
        }

        // Check if approval decision just arrived for a previously pending high-risk tool call
        if (
          !pendingApprovalHandled &&
          latestCheckpoint?.stateJson.pendingToolCall &&
          run.approvalStateJson
        ) {
          pendingApprovalHandled = true;
          const pendingCall = latestCheckpoint.stateJson.pendingToolCall;
          if (run.approvalStateJson.status === "approved") {
            const outcome = await executeDeepWorkTool({
              run,
              workspaceOwnerId,
              toolName: pendingCall.name,
              args: pendingCall.args,
              toolCallId: pendingCall.id,
              readSet,
              signal,
              modelClient: this.deps.modelClient,
              deps: this.deps,
            });
            if (outcome.kind === "executed") {
              for (const f of outcome.changedFiles) changedFiles.add(f);
              for (const l of outcome.inspectedLocations) workspaceLocations.add(l);
              sourcesDraft = capArrayTail([...sourcesDraft, ...outcome.sources], MAX_SOURCES_DRAFT);
              const safeResult = boundDeepWorkToolResult(
                redactSecretsInObject(outcome.result) as Record<string, unknown>,
              );
              contents.push({
                role: "user",
                parts: [
                  {
                    functionResponse: {
                      id: pendingCall.id,
                      name: pendingCall.name,
                      response: safeResult,
                    },
                  },
                ],
              });
            }
          } else if (run.approvalStateJson.status === "rejected") {
            contents.push({
              role: "user",
              parts: [
                {
                  functionResponse: {
                    id: pendingCall.id,
                    name: pendingCall.name,
                    response: {
                      ok: false,
                      rejectedByUser: true,
                      message: `User rejected execution of '${pendingCall.name}'. Proceed without it or summarize cleanly.`,
                    },
                  },
                },
              ],
            });
          }
          latestCheckpoint.stateJson.pendingToolCall = null;
          await saveDeepWorkCheckpoint({
            runId: run.id,
            userId: run.userId,
            stage: "approval_resolved",
            state: {
              stage: "approval_resolved",
              turn,
              stepsCompleted,
              contents,
              findingsDraft,
              sourcesDraft,
              workspaceLocations: Array.from(workspaceLocations),
              changedFiles: Array.from(changedFiles),
              unresolvedErrors,
              pendingToolCall: null,
              summary: `Processed approval decision (${run.approvalStateJson.status}) for '${pendingCall.name}'.`,
            },
            summary: `Processed approval decision for '${pendingCall.name}'.`,
            expectedLeaseOwner: this.workerId,
            expectedLeaseGeneration: leaseGen,
          });
          await this.updateRunFenced(run.id, leaseGen, {
            approvalStateJson: null,
          });
        }

        // Budget / deadline guards -> graceful partial report
        const nowMs = Date.now();
        const costUsd = run.usageJson.estimatedCostMicroUsd / 1_000_000;
        let budgetExhaustionReason: string | null = null;
        if (nowMs >= new Date(run.deadlineAt).getTime()) {
          budgetExhaustionReason = `Wall-clock deadline reached (${run.budgetJson.maxDurationMs}ms).`;
        } else if (run.usageJson.stepsExecuted >= run.budgetJson.maxSteps) {
          budgetExhaustionReason = `Step budget reached (${run.usageJson.stepsExecuted}/${run.budgetJson.maxSteps}).`;
        } else if (run.usageJson.totalTokens >= run.budgetJson.maxTokens) {
          budgetExhaustionReason = `Token budget reached (${run.usageJson.totalTokens}/${run.budgetJson.maxTokens}).`;
        } else if (costUsd >= run.budgetJson.maxCostUsd) {
          budgetExhaustionReason = `Cost budget reached ($${costUsd.toFixed(4)} / $${run.budgetJson.maxCostUsd}).`;
        } else if (run.usageJson.toolCallsExecuted >= run.budgetJson.maxToolCalls) {
          budgetExhaustionReason = `Tool call budget reached (${run.usageJson.toolCallsExecuted}/${run.budgetJson.maxToolCalls}).`;
        }

        if (budgetExhaustionReason) {
          await commitDeepWorkCompletionWithOutbox({
            run,
            terminalStatus: "partial",
            summary: `DeepWork paused cleanly due to budget limit: ${budgetExhaustionReason}`,
            findings: findingsDraft,
            sources: sourcesDraft,
            workspaceLocations: Array.from(workspaceLocations),
            changedFiles: Array.from(changedFiles),
            confidenceLevel: findingsDraft.length > 0 ? "medium" : "low",
            confidenceNotes: budgetExhaustionReason,
            knowledgeGaps: [budgetExhaustionReason],
            unresolvedErrors,
            expectedLeaseOwner: this.workerId,
            expectedLeaseGeneration: leaseGen,
          });
          return;
        }

        // Enforce context/memory compaction before each turn
        const compacted = compactDeepWorkContents(
          contents,
          run.modelSnapshotJson.contextWindow,
        );
        if (compacted.compacted) {
          contents = compacted.contents;
        }

        turn += 1;
        const turnResult = await executeDeepWorkModelTurn({
          snapshot: run.modelSnapshotJson,
          userId: run.userId,
          systemInstruction: contextBundle.systemInstruction,
          tools,
          contents,
          deadlineAt: new Date(run.deadlineAt).getTime(),
          signal,
          modelClient: this.deps.modelClient,
        });

        if (signal.aborted) {
          throw new Error("Run aborted while awaiting model turn.");
        }

        run.usageJson = applyUsageDelta(
          run.usageJson,
          {
            ...turnResult.usageDelta,
            turnsExecuted: 1,
          },
          runStartMs,
        );
        run = await this.updateRunFenced(run.id, leaseGen, {
          usageJson: run.usageJson as unknown as Record<string, unknown>,
        });

        const modelContent = turnResult.response.content;
        contents.push(modelContent);

        const functionCalls = (modelContent.parts ?? []).filter(
          (p) => Boolean(p.functionCall?.name),
        );
        const textOutput = (modelContent.parts ?? [])
          .filter((p) => typeof p.text === "string" && !p.thought)
          .map((p) => p.text!)
          .join("\n")
          .trim();

        if (functionCalls.length === 0) {
          const parsed = parseStructuredReportFromText(textOutput);
          // Guard against empty/malformed model responses masquerading as successful completion
          if (!textOutput && !parsed) {
            consecutiveEmptyResponses += 1;
            if (consecutiveEmptyResponses <= 2) {
              unresolvedErrors = capArrayTail(
                [
                  ...unresolvedErrors,
                  `Turn ${turn}: model returned empty response without tool calls or report.`,
                ],
                MAX_UNRESOLVED_ERRORS,
              );
              contents.push({
                role: "user",
                parts: [
                  {
                    text: "Your previous response was empty. Either invoke one of the available tools or return the structured JSON final report.",
                  },
                ],
              });
              continue;
            }
            throw new Error(
              "Model returned repeated empty or malformed responses without tool calls or summary.",
            );
          }
          consecutiveEmptyResponses = 0;

          const finalFindings = capArrayTail(
            parsed?.findings ?? findingsDraft,
            MAX_FINDINGS_DRAFT,
          );
          const finalSources = capArrayTail(
            [...sourcesDraft, ...(parsed?.sources ?? [])],
            MAX_SOURCES_DRAFT,
          );
          const finalLocations = [
            ...Array.from(workspaceLocations),
            ...(parsed?.workspaceLocations ?? []),
          ];
          const finalSummary =
            parsed?.summary ||
            textOutput ||
            `Completed DeepWork investigation for: ${run.objective}`;

          await saveDeepWorkCheckpoint({
            runId: run.id,
            userId: run.userId,
            stage: "completing",
            state: {
              stage: "completing",
              turn,
              stepsCompleted,
              contents,
              findingsDraft: finalFindings,
              sourcesDraft: finalSources,
              workspaceLocations: finalLocations,
              changedFiles: Array.from(changedFiles),
              unresolvedErrors: capArrayTail(
                [...unresolvedErrors, ...(parsed?.unresolvedErrors ?? [])],
                MAX_UNRESOLVED_ERRORS,
              ),
              summary: finalSummary.slice(0, 500),
            },
            summary: `Completed final synthesis at turn ${turn}.`,
            expectedLeaseOwner: this.workerId,
            expectedLeaseGeneration: leaseGen,
          });

          await commitDeepWorkCompletionWithOutbox({
            run,
            terminalStatus: "completed",
            summary: finalSummary,
            findings:
              finalFindings.length > 0
                ? finalFindings
                : [
                    {
                      title: "DeepWork Investigation Summary",
                      detail: finalSummary,
                      confidence: "medium",
                    },
                  ],
            sources: finalSources,
            workspaceLocations: finalLocations,
            changedFiles: Array.from(changedFiles),
            confidenceLevel: parsed?.confidenceLevel,
            confidenceNotes: parsed?.confidenceNotes,
            knowledgeGaps: parsed?.knowledgeGaps,
            unresolvedErrors: capArrayTail(
              [...unresolvedErrors, ...(parsed?.unresolvedErrors ?? [])],
              MAX_UNRESOLVED_ERRORS,
            ),
            recommendedNextSteps: parsed?.recommendedNextSteps,
            expectedLeaseOwner: this.workerId,
            expectedLeaseGeneration: leaseGen,
          });
          return;
        }

        consecutiveEmptyResponses = 0;

        // Execute tool calls in sequence with journal + checkpointing
        const responseParts: GeminiContent["parts"] = [];
        let pausedForApproval = false;

        for (let idx = 0; idx < functionCalls.length; idx += 1) {
          if (signal.aborted) {
            throw new Error("Run aborted during tool batch execution.");
          }

          const call = functionCalls[idx].functionCall!;
          const args = (call.args ?? {}) as Record<string, unknown>;
          stepsCompleted += 1;
          const stepKey = `turn-${turn}-call-${idx + 1}-${call.name}`;

          const journal = await beginDeepWorkStep({
            runId: run.id,
            userId: run.userId,
            stepKey,
            sequence: stepsCompleted,
            title: `Execute ${call.name}`,
            stepKind: "tool_call",
            toolName: call.name,
            idempotencyKey: `${run.id}:${stepKey}`,
            inputSummary: args,
          });

          if (journal.decision === "already_completed" && journal.step.outputSummary) {
            const safeReplay = boundDeepWorkToolResult(journal.step.outputSummary);
            responseParts.push({
              functionResponse: {
                id: call.id,
                name: call.name,
                response: safeReplay,
              },
            });
            continue;
          }

          await appendDeepWorkEvent({
            runId: run.id,
            userId: run.userId,
            type: "deepwork_step_started",
            stage: `tool:${call.name}`,
            message: `Step ${stepsCompleted}: executing ${call.name}.`,
            payload: { stepKey, toolName: call.name, leaseGeneration: leaseGen },
          });

          const matchedDecl = (
            declarations as Array<{ name?: string; parameters?: Record<string, unknown> }>
          ).find((d) => d.name === call.name);
          const argValidation = validateToolCallExecutionArgs(
            call.name,
            args,
            matchedDecl?.parameters,
          );
          if (!argValidation.valid) {
            await failDeepWorkStep({
              runId: run.id,
              stepKey,
              status: "failed",
              error: argValidation.error,
            });
            unresolvedErrors = capArrayTail(
              [...unresolvedErrors, argValidation.error],
              MAX_UNRESOLVED_ERRORS,
            );
            responseParts.push({
              functionResponse: {
                id: call.id,
                name: call.name,
                response: {
                  ok: false,
                  code: argValidation.code,
                  error: argValidation.error,
                },
              },
            });
            continue;
          }

          const outcome = await executeDeepWorkTool({
            run,
            workspaceOwnerId,
            toolName: call.name,
            args,
            toolCallId: call.id,
            readSet,
            signal,
            modelClient: this.deps.modelClient,
            deps: this.deps,
          });

          if (outcome.kind === "approval_required") {
            await failDeepWorkStep({
              runId: run.id,
              stepKey,
              status: "blocked",
              error: outcome.approval.reason,
            });
            const checkpointPayload: DeepWorkCheckpointPayload = {
              stage: "waiting_for_approval",
              turn,
              stepsCompleted,
              contents,
              findingsDraft,
              sourcesDraft,
              workspaceLocations: Array.from(workspaceLocations),
              changedFiles: Array.from(changedFiles),
              unresolvedErrors,
              pendingToolCall: {
                id: call.id,
                name: call.name,
                args,
              },
              summary: outcome.approval.reason,
            };
            await saveDeepWorkCheckpoint({
              runId: run.id,
              userId: run.userId,
              stage: "waiting_for_approval",
              state: checkpointPayload,
              summary: outcome.approval.reason,
              expectedLeaseOwner: this.workerId,
              expectedLeaseGeneration: leaseGen,
            });
            await this.updateRunFenced(run.id, leaseGen, {
              status: "waiting_for_approval",
              currentStage: "waiting_for_approval",
              approvalStateJson: outcome.approval as unknown as Record<string, unknown>,
              leaseOwner: null,
              leaseGeneration: leaseGen + 1,
              leaseExpiresAt: null,
            });
            await appendDeepWorkEvent({
              runId: run.id,
              userId: run.userId,
              type: "approval_requested",
              stage: "waiting_for_approval",
              message: outcome.approval.reason,
              payload: { approval: outcome.approval },
              liveStatus: "waiting",
            });
            pausedForApproval = true;
            break;
          }

          if (outcome.kind === "blocked") {
            await failDeepWorkStep({
              runId: run.id,
              stepKey,
              status: "blocked",
              error: outcome.reason,
            });
            unresolvedErrors = capArrayTail(
              [...unresolvedErrors, outcome.reason],
              MAX_UNRESOLVED_ERRORS,
            );
            responseParts.push({
              functionResponse: {
                id: call.id,
                name: call.name,
                response: { ok: false, blocked: true, error: outcome.reason },
              },
            });
            continue;
          }

          const boundedResult = boundDeepWorkToolResult(
            redactSecretsInObject(outcome.result) as Record<string, unknown>,
          );
          await completeDeepWorkStep({
            runId: run.id,
            stepKey,
            outputSummary: boundedResult,
          });
          for (const f of outcome.changedFiles) changedFiles.add(f);
          for (const l of outcome.inspectedLocations) workspaceLocations.add(l);
          sourcesDraft = capArrayTail([...sourcesDraft, ...outcome.sources], MAX_SOURCES_DRAFT);

          run.usageJson = applyUsageDelta(
            run.usageJson,
            {
              stepsExecuted: 1,
              toolCallsExecuted: 1,
              titanCalls: call.name === "summon_titan" ? 1 : 0,
            },
            runStartMs,
          );

          responseParts.push({
            functionResponse: {
              id: call.id,
              name: call.name,
              response: boundedResult,
            },
          });
        }

        if (pausedForApproval) {
          return;
        }

        contents.push({ role: "user", parts: responseParts });

        run = await this.updateRunFenced(run.id, leaseGen, {
          usageJson: run.usageJson as unknown as Record<string, unknown>,
        });

        await saveDeepWorkCheckpoint({
          runId: run.id,
          userId: run.userId,
          stage: `turn_${turn}_completed`,
          state: {
            stage: `turn_${turn}_completed`,
            turn,
            stepsCompleted,
            contents,
            findingsDraft,
            sourcesDraft,
            workspaceLocations: Array.from(workspaceLocations),
            changedFiles: Array.from(changedFiles),
            unresolvedErrors,
            summary: `Completed turn ${turn} (${stepsCompleted} steps executed).`,
          },
          summary: `Checkpoint after turn ${turn} (${stepsCompleted} steps).`,
          expectedLeaseOwner: this.workerId,
          expectedLeaseGeneration: leaseGen,
        });
      }
    } catch (err) {
      if (
        err instanceof DeepWorkLeaseLostError ||
        err instanceof DeepWorkRunCancelledError
      ) {
        logger.info(
          {
            ...buildDeepWorkLogContext({
              userId: run.userId,
              projectId: run.workspaceId,
              backgroundTaskId: run.id,
              parentTaskId: run.parentTaskId,
              workerId: this.workerId,
              leaseGeneration: leaseGen,
            }),
            code: err.code,
          },
          "DeepWork run execution halted cleanly",
        );
        return;
      }

      const meta = this.activeRunMeta.get(run.id);
      if (signal.aborted) {
        if (meta?.abortReason === "lease_lost") {
          return;
        }
        if (meta?.abortReason === "user_signal") {
          const latestAfterAbort = await getDeepWorkRunByIdInternal(run.id);
          if (
            !latestAfterAbort ||
            latestAfterAbort.status === "cancelled" ||
            latestAfterAbort.status === "paused" ||
            isTerminalDeepWorkStatus(latestAfterAbort.status)
          ) {
            return;
          }
        }
        if (meta?.abortReason === "shutdown") {
          // Save checkpoint cleanly (fenced) and re-queue for immediate pickup on restart
          try {
            if (contents.length > 0) {
              await saveDeepWorkCheckpoint({
                runId: run.id,
                userId: run.userId,
                stage: "worker_shutdown",
                state: {
                  stage: "worker_shutdown",
                  turn,
                  stepsCompleted,
                  contents,
                  findingsDraft,
                  sourcesDraft,
                  workspaceLocations: Array.from(workspaceLocations),
                  changedFiles: Array.from(changedFiles),
                  unresolvedErrors,
                  summary: `Worker draining at turn ${turn}; saved checkpoint for immediate resume.`,
                },
                summary: `Graceful shutdown checkpoint at turn ${turn}.`,
                expectedLeaseOwner: this.workerId,
                expectedLeaseGeneration: leaseGen,
              });
            }
            await this.updateRunFenced(run.id, leaseGen, {
              status: "queued",
              currentStage: "graceful_shutdown_requeued",
              leaseOwner: null,
              leaseGeneration: leaseGen + 1,
              leaseExpiresAt: null,
              nextRetryAt: new Date(),
            });
          } catch {
            // Lease already lost or run paused/cancelled
          }
          return;
        }
      }

      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const latest = await getDeepWorkRunByIdInternal(run.id);
      if (
        !latest ||
        latest.status === "cancelled" ||
        latest.status === "paused" ||
        isTerminalDeepWorkStatus(latest.status)
      ) {
        return;
      }
      if (
        latest.status !== "running" ||
        latest.leaseOwner !== this.workerId ||
        (latest.leaseGeneration ?? 0) !== leaseGen
      ) {
        logger.warn(
          buildDeepWorkLogContext({
            userId: latest.userId,
            backgroundTaskId: latest.id,
            workerId: this.workerId,
            leaseGeneration: leaseGen,
          }),
          "DeepWork error recovery skipped because lease is no longer held by this worker",
        );
        return;
      }

      const classified = classifyDeepWorkProviderError(err);

      if (classified.category === "context_length" && !compactedOnError) {
        compactedOnError = true;
        const retryCount = (latest.usageJson.transientRetries ?? 0) + 1;
        const maxTransient = latest.budgetJson.maxTransientRetries ?? 4;
        if (retryCount <= maxTransient) {
          const compacted = compactDeepWorkContents(
            contents,
            latest.modelSnapshotJson.contextWindow,
            10,
          );
          if (compacted.compacted) {
            contents = compacted.contents;
            try {
              await saveDeepWorkCheckpoint({
                runId: latest.id,
                userId: latest.userId,
                stage: "context_compacted",
                state: {
                  stage: "context_compacted",
                  turn,
                  stepsCompleted,
                  contents,
                  findingsDraft,
                  sourcesDraft,
                  workspaceLocations: Array.from(workspaceLocations),
                  changedFiles: Array.from(changedFiles),
                  unresolvedErrors: capArrayTail(
                    [...unresolvedErrors, msg],
                    MAX_UNRESOLVED_ERRORS,
                  ),
                  summary: `Compacted conversation history after context length error at turn ${turn}.`,
                },
                summary: "Compacted context after context-length error.",
                expectedLeaseOwner: this.workerId,
                expectedLeaseGeneration: leaseGen,
              });
              await this.updateRunFenced(latest.id, leaseGen, {
                status: "queued",
                currentStage: "context_compaction_retry",
                leaseOwner: null,
                leaseGeneration: leaseGen + 1,
                leaseExpiresAt: null,
                nextRetryAt: new Date(),
                usageJson: applyUsageDelta(latest.usageJson, {
                  transientRetries: 1,
                }) as unknown as Record<string, unknown>,
                errorSummary: msg.slice(0, 500),
              });
              await appendDeepWorkEvent({
                runId: latest.id,
                userId: latest.userId,
                type: "deepwork_context_compacted_retry",
                stage: "context_compaction_retry",
                message: "Compacted DeepWork context after token limit error; retrying.",
                payload: { retryCount },
                liveStatus: "queued",
              }).catch(() => undefined);
              return;
            } catch (retryErr) {
              if (retryErr instanceof DeepWorkLeaseLostError) return;
            }
          }
        }
      }

      if (
        classified.category === "rate_limit" &&
        latest.usageJson.rateLimitRetries < latest.budgetJson.maxRateLimitRetries
      ) {
        const retryCount = latest.usageJson.rateLimitRetries + 1;
        const baseMs =
          classified.retryAfterMs ??
          Math.min(60_000, this.rateLimitBaseDelayMs * 2 ** (retryCount - 1));
        const jitterMs = Math.floor(baseMs * Math.random() * 0.2);
        const backoffMs = baseMs + jitterMs;
        const nextRetryAt = new Date(Date.now() + backoffMs);

        try {
          await this.updateRunFenced(latest.id, leaseGen, {
            status: "queued",
            currentStage: "rate_limit_backoff",
            leaseOwner: null,
            leaseGeneration: leaseGen + 1,
            leaseExpiresAt: null,
            nextRetryAt,
            usageJson: {
              ...latest.usageJson,
              rateLimitRetries: retryCount,
            } as unknown as Record<string, unknown>,
            errorSummary: msg.slice(0, 500),
          });
          await appendDeepWorkEvent({
            runId: latest.id,
            userId: latest.userId,
            type: "deepwork_rate_limit_backoff",
            stage: "rate_limit_backoff",
            message: `Transient rate limit; scheduled retry #${retryCount} in ${backoffMs}ms.`,
            payload: { retryCount, backoffMs },
            liveStatus: "queued",
          }).catch(() => undefined);
        } catch (retryErr) {
          if (retryErr instanceof DeepWorkLeaseLostError) return;
        }
        return;
      }

      const transientUsed = latest.usageJson.transientRetries ?? 0;
      const maxTransient = latest.budgetJson.maxTransientRetries ?? 4;
      if (
        classified.category === "transient_network" &&
        transientUsed < maxTransient
      ) {
        const retryCount = transientUsed + 1;
        const baseMs = Math.min(
          30_000,
          this.transientRetryBaseDelayMs * 2 ** (retryCount - 1),
        );
        const jitterMs = Math.floor(baseMs * Math.random() * 0.25);
        const backoffMs = baseMs + jitterMs;
        const nextRetryAt = new Date(Date.now() + backoffMs);

        try {
          await this.updateRunFenced(latest.id, leaseGen, {
            status: "queued",
            currentStage: "transient_retry_backoff",
            leaseOwner: null,
            leaseGeneration: leaseGen + 1,
            leaseExpiresAt: null,
            nextRetryAt,
            usageJson: {
              ...latest.usageJson,
              transientRetries: retryCount,
            } as unknown as Record<string, unknown>,
            errorSummary: msg.slice(0, 500),
          });
          await appendDeepWorkEvent({
            runId: latest.id,
            userId: latest.userId,
            type: "deepwork_transient_retry_backoff",
            stage: "transient_retry_backoff",
            message: `Transient provider/network error; scheduled retry #${retryCount} in ${backoffMs}ms.`,
            payload: { retryCount, backoffMs, category: classified.category },
            liveStatus: "queued",
          }).catch(() => undefined);
        } catch (retryErr) {
          if (retryErr instanceof DeepWorkLeaseLostError) return;
        }
        return;
      }

      const cp = await getLatestDeepWorkCheckpoint(run.id);
      await commitDeepWorkCompletionWithOutbox({
        run: latest,
        terminalStatus: "failed",
        summary: `DeepWork failed: ${msg}`,
        findings: cp?.stateJson.findingsDraft ?? findingsDraft,
        sources: cp?.stateJson.sourcesDraft ?? sourcesDraft,
        workspaceLocations:
          cp?.stateJson.workspaceLocations ?? Array.from(workspaceLocations),
        changedFiles: cp?.stateJson.changedFiles ?? Array.from(changedFiles),
        unresolvedErrors: capArrayTail([...unresolvedErrors, msg], MAX_UNRESOLVED_ERRORS),
        recommendedNextSteps: [
          "Inspect the unresolved error and either resume with adjusted budget/model or handle in foreground.",
        ],
        expectedLeaseOwner: this.workerId,
        expectedLeaseGeneration: leaseGen,
      }).catch((commitErr) => {
        if (
          commitErr instanceof DeepWorkLeaseLostError ||
          commitErr instanceof DeepWorkRunCancelledError
        ) {
          return;
        }
        throw commitErr;
      });
    } finally {
      clearInterval(leaseTimer);
      unregisterAbort();
      readSet.clear();
      await releaseDeepWorkRunLease(run.id, this.workerId, leaseGen).catch(
        () => undefined,
      );
    }
  }
}

let singletonDeepWorkWorker: DeepWorkBackgroundWorker | null = null;
let healthObserver: ((worker: DeepWorkBackgroundWorker | null) => void) | null = null;

export function setDeepWorkWorkerHealthObserver(
  fn: ((worker: DeepWorkBackgroundWorker | null) => void) | null,
): void {
  healthObserver = fn;
  if (fn) fn(singletonDeepWorkWorker);
}

export function getActiveDeepWorkWorker(): DeepWorkBackgroundWorker | null {
  return singletonDeepWorkWorker;
}

export function getDeepWorkWorkerHealthSnapshot(): DeepWorkWorkerHealthSnapshot {
  if (!singletonDeepWorkWorker) {
    return {
      running: false,
      stopping: false,
      workerId: null,
      activeRunCount: 0,
      maxConcurrency: 0,
      tickInFlight: false,
      lastTickAt: null,
      lastSweepAt: null,
    };
  }
  return singletonDeepWorkWorker.getHealthSnapshot();
}

export async function startDeepWorkWorker(
  config?: DeepWorkWorkerConfig,
): Promise<DeepWorkBackgroundWorker> {
  if (!singletonDeepWorkWorker) {
    singletonDeepWorkWorker = new DeepWorkBackgroundWorker(config);
  }
  healthObserver?.(singletonDeepWorkWorker);
  await singletonDeepWorkWorker.start();
  return singletonDeepWorkWorker;
}

export async function stopDeepWorkWorker(): Promise<void> {
  if (singletonDeepWorkWorker) {
    await singletonDeepWorkWorker.stop();
    singletonDeepWorkWorker = null;
    healthObserver?.(null);
  }
}
