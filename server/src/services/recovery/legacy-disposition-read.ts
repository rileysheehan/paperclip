import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, desc, eq, getTableColumns, gte, sql } from "drizzle-orm";
import { recoveryRunResultColumn } from "./run-result-read.js";

/**
 * A legacy run's own last status write for one issue: an `issue.updated` row
 * logged by the run's agent under the run's id, for this issue and company.
 * This is the disposition the run recorded, whatever the issue's status is
 * now (a later handoff may have reopened it). Returns null when the run wrote
 * no status, or when the platform itself wrote this issue's status at any time
 * since the run started: such a write (for example the invariant lifting a
 * self-block behind the live run, which may be logged before the agent's own
 * row) can supersede the run's write, so the run keeps today's repair path.
 */
export async function readRunRecordedDisposition(
  db: Db,
  scope: { companyId: string; issueId: string; runId: string; agentId: string; since: Date },
): Promise<string | null> {
  const issueRow = and(eq(activityLog.companyId, scope.companyId), eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, scope.issueId), sql`${activityLog.details} ? 'status'`);
  const [own, platform] = await Promise.all([
    db.select({ status: sql<unknown>`${activityLog.details}->'status'` }).from(activityLog)
      .where(and(issueRow, eq(activityLog.runId, scope.runId), eq(activityLog.actorType, "agent"),
        eq(activityLog.actorId, scope.agentId), eq(activityLog.action, "issue.updated")))
      .orderBy(desc(activityLog.createdAt)).limit(1),
    db.select({ id: activityLog.id }).from(activityLog)
      .where(and(issueRow, eq(activityLog.actorType, "system"), gte(activityLog.createdAt, scope.since))).limit(1),
  ]);
  const status = own[0]?.status;
  if (typeof status !== "string" || !status || platform.length > 0) return null;
  return status;
}

export async function readLegacyDispositionSource(
  db: Db,
  scope: { companyId: string; issueId: string; runId: string },
) {
  const where = and(eq(heartbeatRuns.id, scope.runId), eq(heartbeatRuns.companyId, scope.companyId));
  const [native] = await db.select({
    issueId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'issueId'`,
    taskId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'taskId'`,
  }).from(heartbeatRuns).where(and(where, eq(heartbeatRuns.runtimeMode, "native"))).limit(1);
  if (native) {
    const bound = [native.issueId, native.taskId]
      .map(value => typeof value === "string" && value.trim().length > 0 ? value : null).find(Boolean) ?? null;
    return { kind: "skip" as const, decision: {
      kind: "skip" as const, reason: bound === scope.issueId ? "native_finalization" : "invalid_issue_binding",
    } };
  }
  const [run] = await db.select({ ...getTableColumns(heartbeatRuns), resultJson: recoveryRunResultColumn })
    .from(heartbeatRuns).where(where).limit(1);
  return { kind: "full" as const, run };
}
