import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import {
  externalOverlapSubqueriesSql,
  extractSingleSqlRow,
  resolveExternalOverlapCheck,
  type ExternalAdmissionTransaction,
} from "../../modules/external-agents/index.js";
import { maxConcurrentConversationRunsSql, maxConcurrentRunsSql } from "./timer-policy.js";
import { conversationLaneRunIds } from "./conversation-lane.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

function buildReplacedRunIds(run: ClaimingRun): string[] {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  return [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
}

function runningCountWhereSql(run: ClaimingRun) {
  const replaced = buildReplacedRunIds(run);
  return and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.agentId, run.agentId),
    eq(heartbeatRuns.status, "running"),
    replaced.length > 0 ? notInArray(heartbeatRuns.id, replaced) : undefined,
  );
}

/**
 * Throws unless `run` has a free slot. MER-2063 conversation lane (opt-in; 0 keeps upstream's single pool and reads
 * nothing more): a person's turn may run up to the combined ceiling `maxConcurrentRuns +
 * maxConcurrentConversationRuns`; any other run sees the shared pool less the person's turns that sit in the lane. The
 * same arithmetic as `allocateRunLanes` in the dispatcher.
 */
async function assertSlotFree(
  tx: Pick<Db, "select">,
  run: ClaimingRun,
  facts: { count: number; limit: number; conversationLimit: number | null },
) {
  let { count, limit } = facts;
  const lane = Math.max(0, Math.floor(Number(facts.conversationLimit ?? 0)));
  if (lane > 0) {
    const running = await tx
      .select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(runningCountWhereSql(run));
    count = running.length;
    const laneRuns = await conversationLaneRunIds(tx, run.companyId, [...running, run]);
    if (laneRuns.has(run.id)) limit += lane;
    else count -= Math.min(running.filter((row) => laneRuns.has(row.id)).length, lane);
  }
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun) {
  const [row] = await tx
    .select({
      limit: maxConcurrentRunsSql(),
      conversationLimit: maxConcurrentConversationRunsSql(),
      count: sql<number>`(SELECT count(*)::int FROM ${heartbeatRuns} WHERE ${runningCountWhereSql(run)})`,
    })
    .from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!row) return;
  await assertSlotFree(tx, run, {
    count: Number(row.count ?? 0), limit: Number(row.limit), conversationLimit: row.conversationLimit,
  });
}

export async function assertNoExternalOverlapAndRunSlotFree(
  tx: ExternalAdmissionTransaction,
  run: ClaimingRun,
): Promise<void> {
  const rows = await tx.execute<{
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
    conversationLimit: number | null;
  }>(sql`
    SELECT
      ${externalOverlapSubqueriesSql(run.companyId, run.agentId)},
      (
        SELECT count(*)::int FROM ${heartbeatRuns}
        WHERE ${runningCountWhereSql(run)}
      ) AS "runningCount",
      (
        SELECT ${maxConcurrentRunsSql()} FROM ${agents}
        WHERE ${agents.id} = ${run.agentId} AND ${agents.companyId} = ${run.companyId}
      ) AS "agentLimit",
      (
        SELECT ${maxConcurrentConversationRunsSql()} FROM ${agents}
        WHERE ${agents.id} = ${run.agentId} AND ${agents.companyId} = ${run.companyId}
      ) AS "conversationLimit"
  `);
  const row = extractSingleSqlRow<{
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
    conversationLimit: number | null;
  }>(rows, "assertNoExternalOverlapAndRunSlotFree");
  await resolveExternalOverlapCheck(tx, run.companyId, run.agentId, {
    hasHold: Boolean(row.hasHold),
    hasMuse: Boolean(row.hasMuse),
    dotBindingId: row.dotBindingId ?? null,
    hasClaimed: Boolean(row.hasClaimed),
  });
  if (row.agentLimit == null) return;
  await assertSlotFree(tx as unknown as Pick<Db, "select">, run, {
    count: Number(row.runningCount ?? 0), limit: Number(row.agentLimit), conversationLimit: row.conversationLimit,
  });
}
