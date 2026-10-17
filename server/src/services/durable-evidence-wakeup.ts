// Internal, server-created authority only. Separate from human chat authority.
import { createHash } from "node:crypto";
import type { DurableChatWakeupRequest } from "./durable-chat-wakeup.js";
export type DurableEvidenceWakeupRequest = DurableChatWakeupRequest;
const trusted = new WeakSet<object>();
export function createDurableEvidenceWakeupRequest(input: Omit<DurableEvidenceWakeupRequest, "idempotencyKey">): DurableEvidenceWakeupRequest {
  if (input.requestedByActorType !== "system" || input.failedRunRetry) throw new Error("evidence_wakeup_authority_denied");
  const request = Object.freeze({...input, idempotencyKey: `evidence-delivery:${createHash("sha256").update(JSON.stringify([
    input.id, input.companyId, input.agentId, input.issueId, input.commentId, input.requestedByActorId,
  ])).digest("hex")}`});
  trusted.add(request);
  return request;
}
export function assertDurableEvidenceWakeupRequest(request: DurableEvidenceWakeupRequest, scope: {
  agentId: string; companyId: string; issueId: string | null; commentId: string | null;
  requestedByActorType?: string; requestedByActorId?: string | null;
}) {
  if (!trusted.has(request) || !scope.issueId || request.agentId !== scope.agentId || request.companyId !== scope.companyId
    || request.issueId !== scope.issueId || request.commentId !== scope.commentId
    || request.requestedByActorType !== scope.requestedByActorType || request.requestedByActorId !== scope.requestedByActorId) {
    throw new Error("evidence_wakeup_binding_denied");
  }
}
