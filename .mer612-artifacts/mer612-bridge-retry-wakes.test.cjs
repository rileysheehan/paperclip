// MER-612 r2: offline controls for mer612-bridge-retry-wakes.cjs's classifier (node --test).
const test = require("node:test");
const assert = require("node:assert");
const { classify, report } = require("./mer612-bridge-retry-wakes.cjs");

const G = 5 * 60 * 1000, CAP = 60 * 60 * 1000;
const T0 = "2026-10-11T11:00:00Z", t0 = Date.parse(T0);
const at = (min) => new Date(t0 + min * 60 * 1000).toISOString();
const row = (o) => ({ wake_id: "w", agent_id: "a", wake_at: T0, wake_status: "coalesced", issue_id: "i", comment_id: "c",
  identifier: "MER-1", parked_run_id: "r", next_start: null, decision: null, brought_forward: false, ...o });
const kind = (o, nowMin = 120) => classify(row(o), t0 + nowMin * 60 * 1000, G, CAP)?.[0] ?? null;

test("out of population: no parked retry at arrival", () => assert.equal(kind({ parked_run_id: null }), null));
test("served by the fix", () => assert.equal(kind({ next_start: at(0.1), brought_forward: true, decision: { outcome: "promoted" } }), "served"));
test("served without the fix (due anyway) is still served", () => assert.equal(kind({ next_start: at(2) }), "served"));
for (const reason of ["issue_not_in_progress", "assignee_changed", "comment_delivered_by_run", "execution_held_by_another_run"]) {
  test(`excluded: deliberate skip ${reason}`, () =>
    assert.equal(kind({ decision: { outcome: "skipped", reason, issueStatus: "in_review" } }), "excluded"));
}
test("excluded: the retry gate suppressed it", () => assert.equal(kind({ brought_forward: true, decision: { outcome: "gate_suppressed" } }), "excluded"));
for (const reason of ["ambiguous_parked_retries", "coalesced_run_no_longer_parked"]) {
  test(`flagged ambiguous: ${reason}`, () => assert.equal(kind({ decision: { outcome: "skipped", reason } }), "ambiguous"));
}
test("capacity_wait: brought forward, started late but within the capacity grace", () =>
  assert.equal(kind({ next_start: at(20), brought_forward: true, decision: { outcome: "promoted" } }), "capacity_wait"));
test("capacity_wait: brought forward, not started yet, young", () =>
  assert.equal(kind({ brought_forward: true, decision: { outcome: "promoted" } }, 30), "capacity_wait"));
test("capacity_wait: promotion failed after the bring-forward (event only, no decision row)", () =>
  assert.equal(kind({ brought_forward: true }, 30), "capacity_wait"));
test("stalled: brought forward, nothing started within the capacity grace", () =>
  assert.equal(kind({ brought_forward: true, decision: { outcome: "promoted" } }, 61), "stalled"));
test("stalled: brought forward, started after the capacity grace", () =>
  assert.equal(kind({ next_start: at(61), brought_forward: true, decision: { outcome: "due_awaiting_scheduler" } }), "stalled"));
test("in_flight: no decision, young", () => assert.equal(kind({}, 3), "in_flight"));
test("unjudged: no decision, no start in grace (the MER-605 shape)", () => assert.equal(kind({ next_start: at(83) }), "unjudged"));
test("unjudged: a deferred receipt with no decision", () => assert.equal(kind({ wake_status: "deferred_issue_execution" }), "unjudged"));
test("unknown: missing wake time or issue", () => {
  assert.equal(kind({ wake_at: null }), "unknown");
  assert.equal(kind({ issue_id: null }), "unknown");
});
test("report: outcomeProven needs a fix-served reply and no flags", () => {
  const now = t0 + 120 * 60 * 1000;
  const ok = report([row({ next_start: at(0.1), brought_forward: true })], now, G, CAP, T0);
  assert.equal(ok.outcomeProven, true);
  const notByFix = report([row({ next_start: at(0.1) })], now, G, CAP, T0);
  assert.equal(notByFix.outcomeProven, false);
  const flagged = report([row({ next_start: at(0.1), brought_forward: true }), row({ wake_id: "w2", next_start: at(83) })], now, G, CAP, T0);
  assert.equal(flagged.flagged, 1);
  assert.equal(flagged.outcomeProven, false);
});
