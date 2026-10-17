import { expect, it } from "vitest";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";

// Carried (MER-3009): upstream #22831 pruned this file in 2026.1203.0-beta.0; the
// carried suppression-evidence guards below still bind the live helper.
it.each([
  null,
  {},
  { cancellation: { expected: false, source: "unknown" } },
  { executionRecovery: { kind: "bootstrap" } },
  { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } },
  { executionRecovery: { kind: "bootstrap", providerWorkStarted: null } },
  { executionRecovery: { kind: "bootstrap", providerWorkStarted: "false" } },
])("does not treat a suppression error label as no-provider proof: %j", (resultJson) => {
  expect(legacyExecutionNeedsReconciliation({ runtimeMode: "legacy", status: "cancelled",
    errorCode: "legacy_disposition_repair_suppressed", resultJson })).toBe(true);
});

it("preserves unknown failures and exhausted-failure accounting outside the suppression writer", () => {
  for (const status of ["failed", "interrupted", "timed_out", "cancelled"]) {
    expect(legacyExecutionNeedsReconciliation({ runtimeMode: "legacy", status,
      errorCode: "provider_outcome_unknown", resultJson: {} })).toBe(true);
  }
  expect(legacyExecutionNeedsReconciliation({ runtimeMode: "legacy", status: "cancelled",
    errorCode: "legacy_disposition_repair_suppressed", scheduledRetryAttempt: 2,
    scheduledRetryReason: "transient_failure", resultJson: {
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    } })).toBe(true);
});
