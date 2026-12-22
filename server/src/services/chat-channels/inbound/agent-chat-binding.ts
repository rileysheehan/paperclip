import { agents, issues, type Db } from "@paperclipai/db";
import { chatExecutionDefaultsSchema } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import type { EndpointRow } from "../runtime-types.js";
import { instanceSettingsService } from "../../instance-settings.js";
import { issueService } from "../../issues.js";
import { persistActivity, type ActivityPublication } from "../../activity-log.js";

type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];
type IssueRow = typeof issues.$inferSelect;

/**
 * Agent Chat binding (MER-2063 phase 3).
 *
 * With `executionDefaults.conversationTarget = "agent_chat"`, a LINKED person's
 * direct message to the endpoint's bot continues that person's one Agent Chat
 * conversation with the endpoint's agent: the same issue the Paperclip Chats
 * page shows (`issues.conversation_agent_id/conversation_user_id`). No new
 * task is created per chat conversation. Unlinked senders, group chats and
 * forum topics keep the stock per-conversation task behaviour, and the
 * binding is off while Agent Chat itself is disabled on the instance.
 */
export function agentChatBindingRequested(
  endpoint: Pick<EndpointRow, "executionDefaults">,
  thread: { isDM: boolean },
  surfaceKind: string,
  userId: string | null,
): boolean {
  if (!userId || !thread.isDM || surfaceKind === "native_thread") return false;
  const parsed = chatExecutionDefaultsSchema.safeParse(endpoint.executionDefaults ?? {});
  return parsed.success && parsed.data.conversationTarget === "agent_chat";
}

export async function agentChatBindingEnabled(db: Db): Promise<boolean> {
  return Boolean((await instanceSettingsService(db).getExperimental()).enableAgentChat);
}

export async function findAgentChatConversation(
  reader: DbOrTx,
  input: { companyId: string; agentId: string; userId: string },
): Promise<IssueRow | null> {
  return reader
    .select()
    .from(issues)
    .where(and(
      eq(issues.companyId, input.companyId),
      eq(issues.conversationAgentId, input.agentId),
      eq(issues.conversationUserId, input.userId),
    ))
    .then((rows) => rows[0] ?? null);
}

/** Same shape as `POST /companies/:companyId/chats/:agentRef` (the web's first send). */
export async function openAgentChatConversation(
  db: Db,
  tx: DbOrTx,
  input: { companyId: string; agentId: string; userId: string },
  publications: ActivityPublication[],
): Promise<IssueRow> {
  const existing = await findAgentChatConversation(tx, input);
  if (existing) return existing;
  const [agent] = await tx
    .select({ name: agents.name })
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
  if (!agent) throw new Error("The endpoint's agent is unavailable");
  const issue = await issueService(db).create(input.companyId, {
    title: `Chat with ${agent.name}`,
    assigneeAgentId: input.agentId,
    conversationAgentId: input.agentId,
    conversationUserId: input.userId,
    conversationState: "waiting",
    status: "in_review",
    createdByUserId: input.userId,
  }, tx as Parameters<ReturnType<typeof issueService>["create"]>[2]);
  const opened = await persistActivity(tx as Db, {
    companyId: input.companyId,
    actorType: "user",
    actorId: input.userId,
    action: "issue.conversation_opened",
    entityType: "issue",
    entityId: issue.id,
    details: { agentId: input.agentId, source: "chat_channel" },
  });
  publications.push(opened.publication);
  return issue;
}
