import { useRef, useState } from "react";
import type { ExecutionBlocker, ExecutionReconciliation } from "@paperclipai/shared";
import { issuesApi, type SettledLegacyReconciliationContext } from "../api/issues";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";

/** The form only for a board user on a settled legacy hold that cannot continue or retry (the conditions
 * ExecutionBlockerNotice used before 2026.1106.0 stopped passing it the blocker). Nothing renders otherwise. */
export function SettledLegacyReconciliationGate({ issueId, blocker, boardUserId, onResolved, className }: {
  issueId: string; blocker: ExecutionBlocker | null | undefined; boardUserId: string | null | undefined;
  onResolved: () => void; className?: string;
}) {
  if (!boardUserId || !blocker?.recoveryActionId || !blocker.runId ||
      blocker.cause !== "legacy_execution_requires_reconciliation" || blocker.runStatus !== "cancelled" ||
      blocker.canContinue || blocker.canRetry) return null;
  return <div className={className}>
    <SettledLegacyReconciliation key={`${issueId}:${blocker.recoveryActionId}:${blocker.runId}:${boardUserId}`}
      issueId={issueId} blocker={blocker} onResolved={onResolved} />
  </div>;
}

/** A human records evidence through the native board-only resolver; no agent attestation. */
export function SettledLegacyReconciliation({ issueId, blocker, onResolved }: {
  issueId: string; blocker: ExecutionBlocker; onResolved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [context, setContext] = useState<SettledLegacyReconciliationContext | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [stopped, setStopped] = useState(false);
  const [outcome, setOutcome] = useState<ExecutionReconciliation["actionOutcome"] | "">("");
  const [completed, setCompleted] = useState("");
  const [remaining, setRemaining] = useState("");
  const [workspace, setWorkspace] = useState("");
  const evidence = `Completed effects (including evidence of none):\n${completed.trim()}\n\nRemaining work and preserved approval gates:\n${remaining.trim()}`;
  const valid = !!context && stopped && !!outcome && completed.trim().length >= 20 && remaining.trim().length >= 20 &&
    evidence.length <= 12000 && (!context.workspaceRepairRequired || workspace.trim().length >= 20);
  const matching = (c: SettledLegacyReconciliationContext) => c.issueId === issueId &&
    c.actionId === blocker.recoveryActionId && c.runId === blocker.runId && c.ownerAgentId === blocker.agentId;
  async function load() {
    if (busy.current) return;
    busy.current = true; setPending(true); setOpen(true); setError(null); setContext(null);
    setStopped(false); setOutcome(""); setCompleted(""); setRemaining(""); setWorkspace("");
    try {
      const c = await issuesApi.reconciliationContext(issueId, blocker.recoveryActionId!);
      if (!matching(c)) throw new Error("The recovery identity changed. Close this form and refresh the task.");
      setContext(c);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to read the recorded execution."); }
    finally { busy.current = false; setPending(false); }
  }
  async function submit() {
    if (busy.current || !valid || !context || !outcome) return;
    busy.current = true; setPending(true); setError(null);
    try {
      // Fresh native read, never a cached projection. The native POST revalidates safety under its issue lock.
      const fresh = await issuesApi.reconciliationContext(issueId, context.actionId);
      if (!matching(fresh) || JSON.stringify(fresh) !== JSON.stringify(context)) {
        setContext(null); setStopped(false);
        throw new Error("Execution evidence changed. Close this form, refresh, and review the current evidence before submitting.");
      }
      const result = await issuesApi.resolveRecoveryAction(issueId, {
        actionId: context.actionId, outcome: "restored", sourceIssueStatus: "todo",
        executionReconciliation: { runId: context.runId, providerStopped: true, actionOutcome: outcome,
          outcomeEvidence: evidence, ...(context.workspaceRepairRequired ? { workspaceRepairEvidence: workspace.trim() } : {}) },
      });
      const recorded = result.recoveryAction.evidence?.executionReconciliation as { runId?: unknown } | undefined;
      if (result.issue.id !== issueId || result.issue.status !== "todo" ||
          result.issue.assigneeAgentId !== context.ownerAgentId || result.recoveryAction.id !== context.actionId ||
          result.recoveryAction.status !== "resolved" || recorded?.runId !== context.runId) {
        throw new Error("The response did not confirm this recovery. Refresh the task before any further action.");
      }
      setOpen(false); setContext(null); onResolved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Submission could not be confirmed. Refresh the task before trying again.");
    } finally { busy.current = false; setPending(false); }
  }
  return <>
    <Button variant="outline" size="sm" onClick={() => void load()} disabled={pending}>Record execution evidence</Button>
    <Dialog open={open} onOpenChange={value => { if (!pending) { setOpen(value); if (!value) setContext(null); } }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Reconcile stopped execution</DialogTitle>
          <DialogDescription>Submit your observed outcomes, not permission to replay past actions. Continuing keeps the task's existing approvals and sign-in/save gates.</DialogDescription>
        </DialogHeader>
        {pending && !context && <p role="status">Reading current execution evidence…</p>}
        {context && <>
          <div className="break-all text-sm space-y-1">
            <p>Run: {context.runId}</p><p>Recovery action: {context.actionId}</p><p>Owner: {context.ownerAgentId}</p>
            <p>Status: {context.run.status}; error: {context.run.errorCode ?? "not recorded"}</p>
            <p>Admitted: {context.run.startedAt ?? "not recorded"}; finished: {context.run.finishedAt ?? "not recorded"}</p>
            <p>Provider PID: {context.run.processPid ?? "not recorded"}; process group: {context.run.processGroupId ?? "not recorded"}. Missing identity alone is not evidence of no effects.</p>
            <p>Environment leases: {context.leases.length === 0 ? "none recorded" : ""}</p>
            {context.leases.map(l => <p key={l.id}>{l.id}: {l.status}; released: {l.releasedAt ?? "not released"}</p>)}
            <p>Retained event metadata (up to 50):</p>
            <ul>{context.events.map((e, i) => <li key={i}>{e.at}: {e.type}</li>)}</ul>
          </div>
          <label className="flex gap-2"><input type="checkbox" checked={stopped} onChange={e => setStopped(e.target.checked)} />I verified the previous provider has stopped or never started, and its effects are accounted for.</label>
          <label>Observed action outcome<select className="block w-full border rounded p-2" name="actionOutcome" value={outcome} onChange={e => setOutcome(e.target.value as typeof outcome)}>
            <option value="">Choose the observed outcome</option><option value="not_performed">No actions performed</option>
            <option value="completed">Actions completed</option><option value="mixed">Mixed: some actions completed</option>
          </select></label>
          <label>Completed effects and evidence (including evidence of none)<textarea className="block w-full border rounded p-2" name="completedEffects" minLength={20} maxLength={5800} rows={3} value={completed} onChange={e => setCompleted(e.target.value)} /></label>
          <label>Remaining work and preserved approval gates<textarea className="block w-full border rounded p-2" name="remainingWork" minLength={20} maxLength={5800} rows={3} value={remaining} onChange={e => setRemaining(e.target.value)} /></label>
          {context.workspaceRepairRequired && <label>Workspace repair evidence<textarea className="block w-full border rounded p-2" name="workspaceRepair" maxLength={12000} rows={3} value={workspace} onChange={e => setWorkspace(e.target.value)} /></label>}
          <p className="text-sm">This records evidence as you, restores the existing task to ready, and queues native continuation. It does not prove a new provider run started, grant new approvals, or authorize repeating completed actions.</p>
          <Button onClick={() => void submit()} disabled={!valid || pending}>{pending ? "Submitting…" : "Submit evidence and continue"}</Button>
        </>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </DialogContent>
    </Dialog>
  </>;
}
