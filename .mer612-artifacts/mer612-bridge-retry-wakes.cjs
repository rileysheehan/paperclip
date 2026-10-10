#!/usr/bin/env node
// MER-612 outcome check (read-only). Riley's Telegram reply arrives through the
// Mercury agent bridge as his comment (plugin `createComment` with actorUserId).
// Before MER-612 its wake coalesced into, or was deferred behind, the owner's
// parked scheduled retry, and the owner sat out the backoff (MER-605: 83 and
// 16 min). The fix decides under the issue lock and records every decision
// (activity `issue.scheduled_retry_retry_now`, source `plugin_human_comment`,
// with the issue status it saw under the lock), and a brought-forward run gets
// a run event naming the comment (`humanCommentRetryNow`).
//
// Population: every bridge-relayed human comment wake since SINCE (any receipt
// status: coalesced, deferred, queued) whose agent had a parked retry on that
// issue at the comment's arrival. Retry timestamps are necessary but not
// sufficient: queue promotion retains retry metadata. Establish the parked
// interval with scheduling/promotion receipts (or the fix's locked receipt),
// and exclude any run promoted before arrival. A still-parked run supplies
// current evidence when no receipt exists. Never use today's issue status.
// This is release-specific lifecycle evidence, not metadata-only inference.
// Each is classified:
//   served          the owner started a run on the issue within GRACE
//   excluded        the fix recorded a deliberate skip (issue not in_progress
//                   under the lock, assignee changed, the comment rode a run
//                   that was not parked, another run held the issue) or the
//                   ordinary retry gate suppressed the run
//   capacity_wait   the fix brought the run forward and it started within
//                   CAP_GRACE, or has not started and the reply is younger than
//                   CAP_GRACE. This is a bounded promotion/start allowance,
//                   not independently established proof of capacity pressure.
//   in_flight       no decision yet, reply younger than GRACE
//   flagged: ambiguous (the fix could not tell which parked run), stalled (the
//   fix brought it forward and nothing started within CAP_GRACE), unjudged (no
//   decision and no start within GRACE: the fix did not act), unknown.
// outcomeProven = at least one served reply the fix brought forward, no flags.
//
// Prints nothing unless something is flagged (cron-silent). Full report to
// stderr as JSON and to MER612_STATE when set. SINCE: MER612_SINCE (ISO), else
// the last "live files are now patched" line of the install log (MER612_LOG),
// else exit 0 silently (nothing installed yet). GRACE: MER612_GRACE_MIN (5);
// CAP_GRACE: MER612_CAP_GRACE_MIN (60).
const fs = require("fs");
const path = require("path");
const HOME = process.env.HOME;

const QUERY = `
with w as (
  select w.id wake_id, w.agent_id, w.created_at wake_at, w.status wake_status,
         w.payload->>'issueId' issue_id, w.payload->>'commentId' comment_id
    from agent_wakeup_requests w
   where w.created_at >= $1::timestamptz
     and w.requested_by_actor_type = 'user'
     and w.payload ? 'commentId'
     and exists (select 1 from activity_log p
                  where p.action = 'issue.comment.created' and p.actor_type = 'plugin'
                    and p.details->>'commentId' = w.payload->>'commentId')
)
select w.*, i.identifier,
       (select r.id from heartbeat_runs r
         where r.agent_id = w.agent_id and r.context_snapshot->>'issueId' = w.issue_id
           and r.scheduled_retry_reason is not null and r.retry_of_run_id is not null
           and r.created_at <= w.wake_at
           and (r.started_at is null or r.started_at > w.wake_at)
           and (r.finished_at is null or r.finished_at > w.wake_at)
           -- Retry metadata survives promotion: null start/finish times do
           -- not distinguish a parked run from an already-queued retry.
           -- Establish a parked interval from lifecycle evidence, including
           -- completed runs, and close it at its first queue promotion.
           and (
             r.status = 'scheduled_retry'
             or exists (select 1 from heartbeat_run_events e
                         where e.run_id = r.retry_of_run_id
                           and e.payload->>'retryRunId' = r.id::text
                           and e.message like 'Scheduled bounded retry %'
                           and e.created_at <= w.wake_at)
             or exists (select 1 from heartbeat_run_events e
                         where e.run_id = r.id and e.event_type = 'lifecycle'
                           and e.message in (
                             'Scheduled retry became due and was promoted to the queued run pool',
                             'Scheduled retry was promoted to the queued run pool')
                           and e.created_at >= w.wake_at)
             or exists (select 1 from heartbeat_run_events e
                         where e.run_id = r.id
                           and e.payload->>'commentId' = w.comment_id
                           and e.payload ? 'humanCommentRetryNow')
           )
           and not exists (select 1 from heartbeat_run_events e
                            where e.run_id = r.id and e.event_type = 'lifecycle'
                              and e.message in (
                                'Scheduled retry became due and was promoted to the queued run pool',
                                'Scheduled retry was promoted to the queued run pool')
                              and e.created_at < w.wake_at)
         order by r.created_at desc limit 1) parked_run_id,
       (select min(s.started_at) from heartbeat_runs s
         where s.agent_id = w.agent_id and s.context_snapshot->>'issueId' = w.issue_id
           and s.started_at >= w.wake_at) next_start,
       (select a.details from activity_log a
         where a.action = 'issue.scheduled_retry_retry_now'
           and a.details->>'source' = 'plugin_human_comment'
           and a.details->>'commentId' = w.comment_id
         order by a.created_at desc limit 1) decision,
       exists (select 1 from heartbeat_run_events e
                where e.payload->>'commentId' = w.comment_id
                  and e.payload ? 'humanCommentRetryNow') brought_forward
  from w left join issues i on i.id::text = w.issue_id
 order by w.wake_at`;

const EXCLUDED_SKIPS = new Set([
  "issue_not_in_progress",
  "assignee_changed",
  "comment_delivered_by_run",
  "execution_held_by_another_run",
]);
const AMBIGUOUS_SKIPS = new Set(["ambiguous_parked_retries", "coalesced_run_no_longer_parked"]);
const FORWARD_OUTCOMES = new Set(["promoted", "promoted_by_scheduler", "due_awaiting_scheduler"]);

function sinceFromLog() {
  const log = process.env.MER612_LOG || path.join(HOME, "agents/state/paperclip-mer612-deploy.log");
  let text;
  try { text = fs.readFileSync(log, "utf8"); } catch { return null; }
  const lines = text.split("\n").filter((l) => /live files are now (patched|original)/.test(l));
  const last = lines.at(-1);
  if (!last || !/patched/.test(last)) return null;
  const m = last.match(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/);
  return m ? m[0] : null;
}

const ms = (v) => (v == null ? null : new Date(v).getTime());

/** Rows without a parked retry at arrival are out of the population: returns null. */
function classify(row, now, graceMs, capGraceMs) {
  if (!row.parked_run_id) return null;
  const d = row.decision ?? null;
  const item = {
    issue: row.identifier ?? row.issue_id, wake: row.wake_id, wakeStatus: row.wake_status, run: row.parked_run_id,
    comment: row.comment_id, wakeAt: row.wake_at, nextStart: row.next_start,
    decision: d ? { outcome: d.outcome, reason: d.reason ?? null, issueStatusUnderLock: d.issueStatus ?? null } : null,
    broughtForward: row.brought_forward === true,
  };
  const t = ms(row.wake_at);
  if (t == null || !row.issue_id) return ["unknown", item];
  const s = ms(row.next_start);
  if (s != null) item.waitS = Math.round((s - t) / 1000);
  if (s != null && s - t <= graceMs) return ["served", item];
  if (d?.outcome === "skipped" && EXCLUDED_SKIPS.has(d.reason)) return ["excluded", item];
  if (d?.outcome === "gate_suppressed") return ["excluded", item];
  if (d?.outcome === "skipped" && AMBIGUOUS_SKIPS.has(d.reason)) return ["ambiguous", item];
  if (item.broughtForward || FORWARD_OUTCOMES.has(d?.outcome)) {
    if (s != null ? s - t <= capGraceMs : now - t <= capGraceMs) return ["capacity_wait", item];
    return ["stalled", item];
  }
  if (now - t <= graceMs) return ["in_flight", item];
  return ["unjudged", item];
}

const FLAGGED = ["ambiguous", "stalled", "unjudged", "unknown"];

function report(rows, now, graceMs, capGraceMs, since) {
  const out = { since, graceMin: graceMs / 60000, capGraceMin: capGraceMs / 60000,
    served: [], excluded: [], capacity_wait: [], in_flight: [], ambiguous: [], stalled: [], unjudged: [], unknown: [] };
  for (const row of rows) {
    const r = classify(row, now, graceMs, capGraceMs);
    if (r) out[r[0]].push(r[1]);
  }
  out.servedCount = out.served.length;
  out.servedByFix = out.served.filter((i) => i.broughtForward).length;
  out.flagged = FLAGGED.reduce((n, k) => n + out[k].length, 0);
  out.outcomeProven = out.servedByFix > 0 && out.flagged === 0;
  return out;
}

const WORDS = {
  ambiguous: () => "met more than one parked retry and the fix could not tell which to start",
  stalled: (i) => `was brought forward but no run started within the capacity grace (${i.waitS != null ? Math.round(i.waitS / 60) + " min" : "none yet"})`,
  unjudged: (i) => `waited ${i.waitS != null ? Math.round(i.waitS / 60) + " min" : "with no start"} on a parked retry and the fix recorded no decision`,
  unknown: () => "could not be judged (wake time or issue missing)",
};

async function main() {
  const since = process.env.MER612_SINCE || sinceFromLog();
  if (!since) return;
  const graceMs = Number(process.env.MER612_GRACE_MIN || 5) * 60 * 1000;
  const capGraceMs = Number(process.env.MER612_CAP_GRACE_MIN || 60) * 60 * 1000;
  // Use Mercury's existing read-only database door; do not package a local
  // database password or duplicate its connection policy in this checker.
  const { execFileSync } = require("node:child_process");
  const rows = JSON.parse(execFileSync(process.execPath, [
    path.join(HOME, "agents/paperclip/pg-read.cjs"), QUERY, JSON.stringify([new Date(since).toISOString()]),
  ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  const out = report(rows, Date.now(), graceMs, capGraceMs, new Date(since).toISOString());
  const json = JSON.stringify(out, null, 1);
  console.error(json);
  if (process.env.MER612_STATE) fs.writeFileSync(process.env.MER612_STATE, json);
  for (const k of FLAGGED) {
    for (const i of out[k]) {
      console.log(`**Heads-up:** a bridge reply on [${i.issue}](https://mg.sheehan.life/MER/issues/${i.issue}) ${WORDS[k](i)} (wake \`${i.wake}\`, run \`${i.run}\`), MER-612.`);
    }
  }
  if (process.env.MER612_FINAL === "1" && out.servedByFix === 0 && out.flagged === 0) {
    console.log("**Heads-up:** no bridge reply has landed on a parked retry since the MER-612 install, so the fix is still unproven live.");
  }
}

module.exports = { QUERY, classify, report, sinceFromLog };
if (require.main === module) {
  main().catch((e) => { console.log(`mer612 check could not read the board: ${e.message}`); process.exit(1); });
}
