import { and, asc, eq } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations, type Db, type issues } from "@paperclipai/db";
import { hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { recordedOwnProcessIds } from "./conversation-continuation.js";

/** Board-only read surface. Never creates evidence, reopens an action or queues work. */
export async function settledLegacyReconciliationContext(db: Db, issue: typeof issues.$inferSelect, actionId: string) {
  const [action] = await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.id, actionId), eq(issueRecoveryActions.companyId, issue.companyId),
    eq(issueRecoveryActions.sourceIssueId, issue.id),
  ));
  const blocker = await getExecutionBlocker(db, issue.companyId, issue.id);
  const automatic = action?.evidence.automaticRecovery as { replay?: unknown } | undefined;
  if (!action || action.status !== "resolved" || action.outcome !== "blocked" ||
      action.cause !== "legacy_execution_requires_reconciliation" || automatic?.replay !== "blocked" ||
      blocker?.recoveryActionId !== action.id || !blocker.runId ||
      !issue.assigneeAgentId || issue.assigneeAgentId !== action.returnOwnerAgentId ||
      ["done", "cancelled"].includes(issue.status) || issue.executionRunId || issue.checkoutRunId) {
    throw conflict("This settled recovery no longer matches the task. Refresh before recording evidence.");
  }
  const [run] = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.id, blocker.runId),
  ));
  if (!run || run.agentId !== issue.assigneeAgentId ||
      (run.nativeIssueId ?? run.contextSnapshot?.issueId) !== issue.id || run.status !== "cancelled") {
    throw conflict("The stopped execution or its owner changed. Inspect the current run.");
  }
  // A recycled PID, or the group it led, is another process's (recordedOwnProcessIds).
  const own = await recordedOwnProcessIds(run);
  for (const pid of [own.pid, own.group]) {
    if (!pid) continue;
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
      throw conflict("The previous provider's process ownership cannot be verified.");
    }
    throw conflict("The previous provider is still running. Stop it before continuing.");
  }
  const leases = await db.select({ id: environmentLeases.id, status: environmentLeases.status,
    releasedAt: environmentLeases.releasedAt }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, issue.companyId), eq(environmentLeases.heartbeatRunId, run.id),
  ));
  if (leases.some(lease => !lease.releasedAt)) throw conflict("The previous execution environment has not released its authority.");
  const [coordinator] = await db.select().from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, issue.companyId), eq(nativeRunFinalizations.runId, run.id),
  ));
  if (coordinator?.leaseOwner || coordinator?.failureDetail?.successorRunId) {
    throw conflict("This execution still has a coordinator or a linked continuation.");
  }
  // Bound display to control-plane event metadata, never logs, argv, payloads or credentials.
  const events = await db.select({ type: heartbeatRunEvents.eventType, at: heartbeatRunEvents.createdAt })
    .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, issue.companyId),
      eq(heartbeatRunEvents.runId, run.id))).orderBy(asc(heartbeatRunEvents.seq)).limit(50);
  return {
    issueId: issue.id, actionId: action.id, runId: run.id, ownerAgentId: issue.assigneeAgentId,
    actionUpdatedAt: action.updatedAt, issueUpdatedAt: issue.updatedAt,
    run: { status: run.status, errorCode: run.errorCode, processPid: run.processPid,
      processGroupId: run.processGroupId, startedAt: run.startedAt, finishedAt: run.finishedAt },
    leases, events, workspaceRepairRequired: hasWorkspaceRestoreFailure(run.resultJson),
  };
}
