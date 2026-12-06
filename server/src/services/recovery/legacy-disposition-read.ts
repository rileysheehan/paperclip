import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, desc, eq, getTableColumns, gte, sql } from "drizzle-orm";
import { recoveryRunResultColumn } from "./run-result-read.js";

/**
 * A legacy run's own last status write for one issue: an `issue.updated` row
 * logged by the run's agent under the run's id, for this issue and company.
 * This is the disposition the run recorded, whatever the issue's status is
 * now (a later handoff may have reopened it). Returns null (no credit) when the
 * run wrote no status, or when a platform (system) status write on the issue
 * since the run started may have superseded it: one logged after that write,
 * or one that moved the issue away from that same status (the invariant
 * lifting a self-block behind the live run can be logged before the agent's
 * own row). A platform write that undid an earlier, different status does not
 * void a distinct later disposition.
 */
export async function readRunRecordedDisposition(
  db: Db,
  scope: { companyId: string; issueId: string; runId: string; agentId: string; since: Date },
): Promise<string | null> {
  const issueRow = and(eq(activityLog.companyId, scope.companyId), eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, scope.issueId), sql`${activityLog.details} ? 'status'`);
  const [own] = await db.select({
    status: sql<unknown>`${activityLog.details}->'status'`,
    // Text keeps Postgres' microseconds for the comparison below.
    createdAt: sql<string>`${activityLog.createdAt}::text`,
  }).from(activityLog)
    .where(and(issueRow, eq(activityLog.runId, scope.runId), eq(activityLog.actorType, "agent"),
      eq(activityLog.actorId, scope.agentId), eq(activityLog.action, "issue.updated")))
    .orderBy(desc(activityLog.createdAt)).limit(1);
  const status = own?.status;
  if (typeof status !== "string" || !status) return null;
  const previous = sql`coalesce(${activityLog.details}->>'previousStatus', ${activityLog.details}->'_previous'->>'status', ${activityLog.details}->>'reopenedFrom')`;
  const superseded = await db.select({ id: activityLog.id }).from(activityLog)
    .where(and(issueRow, eq(activityLog.actorType, "system"), gte(activityLog.createdAt, scope.since),
      sql`(${activityLog.createdAt} > ${own.createdAt}::timestamptz or ${previous} = ${status})`)).limit(1);
  return superseded.length > 0 ? null : status;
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
