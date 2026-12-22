import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { maxConcurrentConversationRunsSql, maxConcurrentRunsSql } from "./timer-policy.js";
import { conversationLaneRunIds } from "./conversation-lane.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun) {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const running = await tx.select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running"),
      notInArray(heartbeatRuns.id, replaced)));
  const [agent] = await tx.select({ limit: maxConcurrentRunsSql(), conversationLimit: maxConcurrentConversationRunsSql() })
    .from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  let count = running.length;
  let limit = Number(agent.limit);
  // MER-2063 conversation lane (opt-in; 0 keeps upstream's single pool): a person's turn may run up to the combined
  // ceiling `maxConcurrentRuns + maxConcurrentConversationRuns`; any other run sees the shared pool less the person's
  // turns that sit in the lane. The same arithmetic as `allocateRunLanes` in the dispatcher.
  const lane = Math.max(0, Math.floor(Number(agent.conversationLimit ?? 0)));
  if (lane > 0) {
    const laneRuns = await conversationLaneRunIds(tx, run.companyId, [...running, run]);
    if (laneRuns.has(run.id)) limit += lane;
    else count -= Math.min(running.filter((row) => laneRuns.has(row.id)).length, lane);
  }
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}
