import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentTaskSessions,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import { and, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { RequestConfirmationPayload, RequestConfirmationResult } from "@paperclipai/shared";
import { badRequest, forbidden, HttpError } from "../errors.js";
import { agentRunWritesRevoked, assertAgentRunWriteAllowed } from "../agent-run-cancellation.js";
import { logger } from "../middleware/logger.js";

/**
 * MER-2199: a metadata-only, single-use read of ONE agent's current task-session
 * selection for ONE task, for an agent caller.
 *
 * `GET /agents/:id/task-sessions` stays board-only for its full listing and every
 * mutation stays board-only. This branch answers only `?view=selection&taskKey=<issue id>`
 * from an agent's signed run JWT, and only when a board user has accepted a
 * human-only `request_confirmation` that binds this exact target, on the issue the
 * caller's live run is working. The authority is consumed by the read (single use)
 * and expires after a fixed window. The answer carries only the selection status
 * and, when selected, `taskKey`, `sessionId` and `lastRunId`; never session
 * parameters, prompts, errors, goals or credentials. Every refusal is the same 403
 * with no session data, so a denied read can never look like an empty selection.
 */

export const TASK_SESSION_SELECTION_VIEW = "selection";
export const TASK_SESSION_SELECTION_AUTHORITY_TTL_MS = 24 * 60 * 60 * 1000;
export const TASK_SESSION_SELECTION_REFUSED_CODE = "task_session_selection_refused";
export const TASK_SESSION_SELECTION_INVALID_REQUEST_CODE = "task_session_selection_invalid_request";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A session id is reported only when it is a plain, bounded token.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const ALLOWED_QUERY_KEYS = new Set(["view", "taskKey"]);

export function taskSessionSelectionTargetKey(targetAgentId: string, taskKey: string) {
  return `agent:${targetAgentId}:task-session-selection:${taskKey}`;
}

export type TaskSessionSelectionStatus = "selected" | "not_selected" | "ambiguous" | "unknown";

export interface TaskSessionSelectionResult {
  view: typeof TASK_SESSION_SELECTION_VIEW;
  agentId: string;
  taskKey: string;
  status: TaskSessionSelectionStatus;
  selection: { taskKey: string; sessionId: string; lastRunId: string | null } | null;
  /** Present only for ambiguous/unknown: why no single selection is reported. */
  reason?: "multiple_rows" | "malformed_row";
}

type ConsumableResult = RequestConfirmationResult & {
  consumedAt?: string | null;
  consumedByRunId?: string | null;
};

interface IssueReadDecider {
  decide(input: {
    actor: Request["actor"];
    action: "issue:read";
    resource: { type: "issue"; companyId: string; issueId: string };
  }): Promise<{ allowed: boolean }>;
}

function readNonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function refused(stage: string, context: Record<string, unknown>): never {
  // Stage names go to the server log only. The caller always sees the same answer.
  logger.warn({ stage, ...context }, "task-session selection read refused");
  throw forbidden("Task-session selection read refused", {
    code: TASK_SESSION_SELECTION_REFUSED_CODE,
  });
}

/** Exactly `view=selection` and one UUID `taskKey`; anything else is malformed. */
export function parseTaskSessionSelectionQuery(query: Request["query"]): { taskKey: string } {
  const invalid = () =>
    badRequest("Task-session selection needs exactly view=selection and one issue id taskKey", {
      code: TASK_SESSION_SELECTION_INVALID_REQUEST_CODE,
    });
  const keys = Object.keys(query ?? {});
  if (keys.some((key) => !ALLOWED_QUERY_KEYS.has(key))) throw invalid();
  if (query.view !== TASK_SESSION_SELECTION_VIEW) throw invalid();
  const taskKey = query.taskKey;
  if (typeof taskKey !== "string" || !UUID_PATTERN.test(taskKey)) throw invalid();
  return { taskKey: taskKey.toLowerCase() };
}

function resultConsumed(result: ConsumableResult | null) {
  return Boolean(readNonEmptyString(result?.consumedByRunId) || readNonEmptyString(result?.consumedAt));
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The card's words name each needle as a whole token (MER-61 is not named by MER-612). */
function textNames(payload: RequestConfirmationPayload, needles: string[]) {
  const text = `${payload.prompt ?? ""}\n${payload.detailsMarkdown ?? ""}`;
  return needles.every((needle) =>
    needle.length > 0
    && new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(needle)}(?![A-Za-z0-9_-])`).test(text));
}

/** Pure: turn the rows for one (company, agent, adapter, task) into a disclosure. */
export function summarizeTaskSessionSelection(
  agentId: string,
  taskKey: string,
  rows: Array<{ taskKey: unknown; sessionParamsJson: unknown; lastRunId: unknown }>,
): TaskSessionSelectionResult {
  const base = { view: TASK_SESSION_SELECTION_VIEW, agentId, taskKey } as const;
  if (rows.length === 0) return { ...base, status: "not_selected", selection: null };
  if (rows.length > 1) return { ...base, status: "ambiguous", selection: null, reason: "multiple_rows" };
  const row = rows[0]!;
  const params = row.sessionParamsJson;
  const sessionId =
    params && typeof params === "object" && !Array.isArray(params)
      ? (params as Record<string, unknown>).sessionId
      : undefined;
  const lastRunId = row.lastRunId ?? null;
  if (
    row.taskKey !== taskKey
    || typeof sessionId !== "string"
    || !SESSION_ID_PATTERN.test(sessionId)
    || (lastRunId !== null && (typeof lastRunId !== "string" || !UUID_PATTERN.test(lastRunId)))
  ) {
    return { ...base, status: "unknown", selection: null, reason: "malformed_row" };
  }
  return {
    ...base,
    status: "selected",
    selection: { taskKey, sessionId, lastRunId: lastRunId as string | null },
  };
}

export function taskSessionSelectionService(db: Db, access: IssueReadDecider) {
  return {
    read: async (req: Request, targetAgentIdParam: string): Promise<TaskSessionSelectionResult> => {
      const actor = req.actor;
      // Shape first: a malformed request says nothing about authority or sessions.
      const { taskKey } = parseTaskSessionSelectionQuery(req.query);
      const targetAgentId = UUID_PATTERN.test(targetAgentIdParam) ? targetAgentIdParam.toLowerCase() : null;

      const actorAgentId = actor.type === "agent" ? readNonEmptyString(actor.agentId) : null;
      const actorCompanyId = actor.type === "agent" ? readNonEmptyString(actor.companyId) : null;
      const actorRunId = actor.type === "agent" ? readNonEmptyString(actor.runId) : null;
      const context = { actorAgentId, actorRunId, targetAgentId, taskKey };
      // Only a signed run JWT binds the run id; an API key's run header is unsigned.
      if (actor.type !== "agent" || actor.source !== "agent_jwt" || !actorAgentId || !actorCompanyId || !actorRunId) {
        refused("caller_not_signed_run", context);
      }
      if ((actor.keyScope?.kind ?? "standard") !== "standard") refused("caller_scope_restricted", context);
      if (!targetAgentId) refused("target_agent_malformed", context);

      // Responsible-user ceiling: same membership rule as assertCompanyAccess, read-only.
      if (readNonEmptyString(actor.onBehalfOfUserId)) {
        const membership = actor.onBehalfOfMemberships?.find(
          (item) => item.companyId === actorCompanyId && item.status === "active",
        );
        if (!membership) refused("responsible_user_unavailable", context);
      }

      const [target] = await db
        .select({ id: agents.id, companyId: agents.companyId })
        .from(agents)
        .where(eq(agents.id, targetAgentId))
        .limit(1);
      if (!target || target.companyId !== actorCompanyId) refused("target_agent_outside_company", context);

      const [run] = await db
        .select({
          status: heartbeatRuns.status,
          resultJson: heartbeatRuns.resultJson,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.id, actorRunId),
          eq(heartbeatRuns.agentId, actorAgentId),
          eq(heartbeatRuns.companyId, actorCompanyId),
        ))
        .limit(1);
      if (!run || run.status !== "running") refused("caller_run_not_live", context);
      // Paperclip's own run-write rule: a Stop that is still winding down revokes writes
      // while the status still reads running. This read spends a card, so it is a write.
      if (agentRunWritesRevoked(run)) refused("caller_run_stop_requested", context);
      const runIssueId = readNonEmptyString(run.contextSnapshot?.issueId);
      if (!runIssueId || !UUID_PATTERN.test(runIssueId)) refused("caller_run_has_no_issue", context);

      // The task must be a real issue in this company that the caller may read.
      const [taskIssue] = await db
        .select({ id: issues.id, identifier: issues.identifier })
        .from(issues)
        .where(and(eq(issues.id, taskKey), eq(issues.companyId, actorCompanyId)))
        .limit(1);
      if (!taskIssue || !readNonEmptyString(taskIssue.identifier)) refused("task_not_found", context);
      const readable = await access.decide({
        actor,
        action: "issue:read",
        resource: { type: "issue", companyId: actorCompanyId, issueId: taskKey },
      });
      if (!readable.allowed) refused("task_not_readable", context);

      const [targetName] = await db
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, targetAgentId))
        .limit(1);

      const targetKey = taskSessionSelectionTargetKey(targetAgentId, taskKey);
      const now = new Date();
      const candidates = await db
        .select({
          id: issueThreadInteractions.id,
          sourceRunId: issueThreadInteractions.sourceRunId,
          payload: issueThreadInteractions.payload,
          result: issueThreadInteractions.result,
          resolvedAt: issueThreadInteractions.resolvedAt,
          createdAt: issueThreadInteractions.createdAt,
        })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, actorCompanyId),
          eq(issueThreadInteractions.issueId, runIssueId),
          eq(issueThreadInteractions.createdByAgentId, actorAgentId),
          eq(issueThreadInteractions.kind, "request_confirmation"),
          eq(issueThreadInteractions.status, "accepted"),
          eq(issueThreadInteractions.effectiveResolverPolicy, "human_only"),
          isNotNull(issueThreadInteractions.resolvedByUserId),
          isNull(issueThreadInteractions.resolvedByAgentId),
          sql`${issueThreadInteractions.payload}->'target'->>'key' = ${targetKey}`,
        ))
        .orderBy(desc(issueThreadInteractions.resolvedAt), desc(issueThreadInteractions.createdAt))
        .limit(10);

      const authority = candidates.find((row) => {
        const payload = row.payload as RequestConfirmationPayload;
        const result = row.result as ConsumableResult | null;
        const resolvedAt = row.resolvedAt ? new Date(row.resolvedAt) : null;
        return payload?.target?.type === "custom"
          && payload.target.key === targetKey
          && result?.outcome === "accepted"
          && !resultConsumed(result)
          && Boolean(row.sourceRunId)
          && row.sourceRunId !== actorRunId
          && resolvedAt !== null
          && resolvedAt.getTime() <= now.getTime()
          && now.getTime() - resolvedAt.getTime() <= TASK_SESSION_SELECTION_AUTHORITY_TTL_MS
          && textNames(payload, [taskIssue.identifier!, targetName?.name ?? ""]);
      });
      if (!authority) refused("authority_missing_expired_or_consumed", context);

      // Spend the authority, recheck every condition at the moment of the spend, and
      // read, all in one transaction. Any refusal or failure rolls the spend back, and
      // two concurrent reads cannot both spend one card.
      return db.transaction(async (tx) => {
        const consumedAt = new Date();
        // One conditional statement carries every card condition; a spend that waited on
        // the row lock is rechecked by Postgres against the row as it is now. The spend
        // marker is merged in SQL, so nothing else in the result is overwritten.
        const [consumed] = await tx
          .update(issueThreadInteractions)
          .set({
            result: sql`coalesce(${issueThreadInteractions.result}, '{}'::jsonb) || jsonb_build_object(
              'consumedAt', ${consumedAt.toISOString()}::text,
              'consumedByRunId', ${actorRunId}::text)`,
            updatedAt: consumedAt,
          })
          .where(and(
            eq(issueThreadInteractions.id, authority.id),
            eq(issueThreadInteractions.companyId, actorCompanyId),
            eq(issueThreadInteractions.issueId, runIssueId),
            eq(issueThreadInteractions.createdByAgentId, actorAgentId),
            eq(issueThreadInteractions.kind, "request_confirmation"),
            eq(issueThreadInteractions.status, "accepted"),
            eq(issueThreadInteractions.effectiveResolverPolicy, "human_only"),
            isNotNull(issueThreadInteractions.resolvedByUserId),
            isNull(issueThreadInteractions.resolvedByAgentId),
            sql`${issueThreadInteractions.payload}->'target'->>'key' = ${targetKey}`,
            sql`${issueThreadInteractions.payload}->'target'->>'type' = 'custom'`,
            isNotNull(issueThreadInteractions.sourceRunId),
            ne(issueThreadInteractions.sourceRunId, actorRunId),
            sql`${issueThreadInteractions.result}->>'outcome' = 'accepted'`,
            sql`coalesce(${issueThreadInteractions.result}->>'consumedByRunId', ${issueThreadInteractions.result}->>'consumedAt') is null`,
          ))
          .returning({
            id: issueThreadInteractions.id,
            resolvedAt: issueThreadInteractions.resolvedAt,
            payload: issueThreadInteractions.payload,
          });
        if (!consumed) refused("authority_lost_at_spend", context);
        // The words Riley read, as they stand at the spend.
        if (!textNames(consumed.payload as RequestConfirmationPayload, [taskIssue.identifier!, targetName?.name ?? ""])) {
          refused("authority_lost_at_spend", context);
        }

        // The run, rechecked under Paperclip's run-write lock (FOR SHARE): a Stop and
        // this spend serialize like any other run write.
        let runAtSpend: Awaited<ReturnType<typeof assertAgentRunWriteAllowed>>;
        try {
          // Paperclip types its write transactions as Db for this helper (case-handoffs does the same).
          runAtSpend = await assertAgentRunWriteAllowed(tx as unknown as Db, actorCompanyId, {
            agentId: actorAgentId,
            runId: actorRunId,
          });
        } catch (err) {
          if (err instanceof HttpError && err.status === 403) refused("caller_run_revoked_at_spend", context);
          throw err;
        }
        if (
          !runAtSpend
          || runAtSpend.status !== "running"
          || readNonEmptyString(runAtSpend.contextSnapshot?.issueId) !== runIssueId
        ) {
          refused("caller_run_not_live_at_spend", context);
        }

        // The task, rechecked after the spend: still this company's, still readable.
        const [taskAtSpend] = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.id, taskKey), eq(issues.companyId, actorCompanyId)))
          .limit(1);
        if (!taskAtSpend) refused("task_not_found_at_spend", context);
        const readableAtSpend = await access.decide({
          actor,
          action: "issue:read",
          resource: { type: "issue", companyId: actorCompanyId, issueId: taskKey },
        });
        if (!readableAtSpend.allowed) refused("task_not_readable_at_spend", context);

        const [current] = await tx
          .select({ adapterType: agents.adapterType })
          .from(agents)
          .where(and(eq(agents.id, targetAgentId), eq(agents.companyId, actorCompanyId)))
          .limit(1);
        if (!current) refused("target_agent_vanished", context);

        const rows = await tx
          .select({
            taskKey: agentTaskSessions.taskKey,
            sessionParamsJson: agentTaskSessions.sessionParamsJson,
            lastRunId: agentTaskSessions.lastRunId,
          })
          .from(agentTaskSessions)
          .where(and(
            eq(agentTaskSessions.companyId, actorCompanyId),
            eq(agentTaskSessions.agentId, targetAgentId),
            eq(agentTaskSessions.adapterType, current.adapterType),
            eq(agentTaskSessions.taskKey, taskKey),
          ))
          .limit(2);
        // The expiry, judged last, after every wait in this transaction (the card row,
        // the run row's FOR SHARE, the reads): nothing is served after the window ends.
        const servedAt = Date.now();
        const resolvedAtSpend = consumed.resolvedAt ? new Date(consumed.resolvedAt).getTime() : Number.NaN;
        if (
          !Number.isFinite(resolvedAtSpend)
          || resolvedAtSpend > servedAt
          || servedAt - resolvedAtSpend > TASK_SESSION_SELECTION_AUTHORITY_TTL_MS
        ) {
          refused("authority_expired_at_spend", context);
        }
        logger.info(
          { ...context, authorityId: authority.id, rows: rows.length },
          "task-session selection read served",
        );
        return summarizeTaskSessionSelection(targetAgentId, taskKey, rows);
      });
    },
  };
}
