// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettledLegacyReconciliationGate } from "./SettledLegacyReconciliation";
import { issuesApi } from "../api/issues";
vi.mock("../api/issues", () => ({ issuesApi: { reconciliationContext: vi.fn(), resolveRecoveryAction: vi.fn() } }));
vi.mock("../api/agents", () => ({ agentsApi: { retryFailedRun: vi.fn() } }));
vi.mock("../api/activity", () => ({ activityApi: { runsForIssue: vi.fn().mockResolvedValue([]) } }));
vi.mock("../lib/router", () => ({ Link: ({ to, children }: any) => <a href={to}>{children}</a> }));
let root: Root, box: HTMLDivElement, client: QueryClient;
const blocker = { recoveryActionId: "action", runId: "run", agentId: "owner", runStatus: "cancelled",
  cause: "legacy_execution_requires_reconciliation", canContinue: false, canRetry: false, nextAction: "Inspect the recorded work." };
const context = { issueId: "issue", actionId: "action", runId: "run", ownerAgentId: "owner",
  actionUpdatedAt: "2026-10-17T06:00:00Z", issueUpdatedAt: "2026-10-17T06:00:00Z",
  run: { status: "cancelled", processPid: null, processGroupId: null, startedAt: "2026-10-17T04:00:00Z", finishedAt: "2026-10-17T04:00:01Z" },
  leases: [{ id: "lease", status: "expired", releasedAt: "2026-10-17T04:00:01Z" }],
  events: [{ type: "lifecycle", at: "2026-10-17T04:00:00Z" }], workspaceRepairRequired: false };
const onRetried = vi.fn();
async function render(user: string | null = "riley") {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <SettledLegacyReconciliationGate issueId="issue" blocker={blocker as never} boardUserId={user} onResolved={onRetried} />
  </QueryClientProvider>));
}
function button(text: string) { return [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text)!; }
async function click(text: string) { await act(async () => button(text).click()); }
async function fill(selector: string, value: string) {
  const el = document.querySelector(selector) as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true })); el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
beforeEach(() => {
  vi.clearAllMocks(); box = document.createElement("div"); document.body.append(box); root = createRoot(box);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.mocked(issuesApi.reconciliationContext).mockResolvedValue(context as never);
  vi.mocked(issuesApi.resolveRecoveryAction).mockResolvedValue({ issue: { id: "issue", status: "todo", assigneeAgentId: "owner" }, recoveryAction: { id: "action", status: "resolved", evidence: { executionReconciliation: { runId: "run" } } } } as never);
});
afterEach(async () => { await act(async () => root.unmount()); client.clear(); box.remove(); });
it("opens a native evidence form for the exact cancelled settled execution, with no pre-attestation", async () => {
  await render(); expect(button("Record execution evidence")).toBeDefined(); await click("Record execution evidence");
  expect(issuesApi.reconciliationContext).toHaveBeenCalledExactlyOnceWith("issue", "action");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("run");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("lease");
  expect((document.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false);
  expect((document.querySelector('[name="completedEffects"]') as HTMLTextAreaElement).value).toBe("");
  expect(button("Submit evidence and continue").disabled).toBe(true);
  expect(issuesApi.resolveRecoveryAction).not.toHaveBeenCalled();
});
async function completeForm() {
  await fill('[name="completedEffects"]', "Verified no provider or external actions ran in this stopped fixture.");
  await fill('[name="remainingWork"]', "The addressed source review is still owed; every sign-in/save approval stays required.");
  await fill('[name="actionOutcome"]', "not_performed");
  await act(async () => (document.querySelector('input[type="checkbox"]') as HTMLInputElement).click());
}
it("submits explicit human evidence through the native route after a fresh exact-context read", async () => {
  await render(); await click("Record execution evidence"); await completeForm();
  expect(button("Submit evidence and continue").disabled).toBe(false);
  await click("Submit evidence and continue");
  expect(issuesApi.reconciliationContext).toHaveBeenCalledTimes(2);
  expect(issuesApi.resolveRecoveryAction).toHaveBeenCalledExactlyOnceWith("issue", {
    actionId: "action", outcome: "restored", sourceIssueStatus: "todo", executionReconciliation: {
      runId: "run", providerStopped: true, actionOutcome: "not_performed",
      outcomeEvidence: "Completed effects (including evidence of none):\nVerified no provider or external actions ran in this stopped fixture.\n\nRemaining work and preserved approval gates:\nThe addressed source review is still owed; every sign-in/save approval stays required.",
    },
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(onRetried).toHaveBeenCalledOnce();
});
it.each(["actionId", "runId", "ownerAgentId", "issueUpdatedAt"])("refuses changed %s before submitting any evidence", async field => {
  await render(); await click("Record execution evidence"); await completeForm();
  vi.mocked(issuesApi.reconciliationContext).mockResolvedValue({ ...context, [field]: "changed" } as never);
  await click("Submit evidence and continue");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("changed");
  expect(issuesApi.resolveRecoveryAction).not.toHaveBeenCalled(); expect(onRetried).not.toHaveBeenCalled();
});
it("shows a native server refusal without closing, claiming success or retrying automatically", async () => {
  await render(); await click("Record execution evidence"); await completeForm();
  vi.mocked(issuesApi.resolveRecoveryAction).mockRejectedValue(new Error("The previous provider is still running."));
  await click("Submit evidence and continue");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("still running");
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(issuesApi.resolveRecoveryAction).toHaveBeenCalledOnce(); expect(onRetried).not.toHaveBeenCalled();
});
it("rejects an unconfirmed success-shaped response", async () => {
  await render(); await click("Record execution evidence"); await completeForm();
  vi.mocked(issuesApi.resolveRecoveryAction).mockResolvedValue({ issue: { id: "issue", status: "blocked" }, recoveryAction: { id: "action", status: "resolved" } } as never);
  await click("Submit evidence and continue");
  expect(onRetried).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("did not confirm");
});
it("does not offer the human evidence form without a board session", async () => {
  await render(null); expect(button("Record execution evidence")).toBeUndefined();
  expect(issuesApi.reconciliationContext).not.toHaveBeenCalled(); expect(issuesApi.resolveRecoveryAction).not.toHaveBeenCalled();
});
it("requires workspace repair evidence when the native context says repair is owed", async () => {
  vi.mocked(issuesApi.reconciliationContext).mockResolvedValue({ ...context, workspaceRepairRequired: true } as never);
  await render(); await click("Record execution evidence"); await completeForm();
  expect(button("Submit evidence and continue").disabled).toBe(true);
  await fill('[name="workspaceRepair"]', "Verified safe staging and repaired the exact failed workspace in this fixture.");
  expect(button("Submit evidence and continue").disabled).toBe(false);
  await click("Submit evidence and continue");
  expect(vi.mocked(issuesApi.resolveRecoveryAction).mock.calls[0][1].executionReconciliation?.workspaceRepairEvidence).toContain("exact failed workspace");
});
it("shows a failed evidence read without a submit path", async () => {
  vi.mocked(issuesApi.reconciliationContext).mockRejectedValue(new Error("Recovery source changed."));
  await render(); await click("Record execution evidence");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("source changed");
  expect(button("Submit evidence and continue")).toBeUndefined(); expect(issuesApi.resolveRecoveryAction).not.toHaveBeenCalled();
});
it("renders nothing unless the hold is a settled legacy one that cannot continue or retry (MER-2017 gate)", async () => {
  for (const change of [{ cause: "execution_owner_active" }, { runStatus: "failed" }, { canContinue: true },
    { canRetry: true }, { recoveryActionId: null }, { runId: null }]) {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <SettledLegacyReconciliationGate issueId="issue" blocker={{ ...blocker, ...change } as never} boardUserId="riley"
        onResolved={onRetried} className="gate" />
    </QueryClientProvider>));
    expect(box.innerHTML, JSON.stringify(change)).toBe("");
  }
  await render(); expect(button("Record execution evidence")).toBeDefined();
});
