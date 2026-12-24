import type { MemberId, RunRecord } from "@thenetwork/core";

export interface EventRow {
  at: Date | string | number;
  actor_type: "member" | "agent" | "engine" | "reviewer" | "admin" | "sim";
  actor_id: string | null;
  type: string;
  object_type: string | null;
  object_id: string | null;
  payload: Record<string, unknown>;
}

/** Network log kinds stored as events (packages/network ctx.log). "learned" and "feedback" hold member facts or words: never stored. */
export const NETWORK_EVENT_KINDS: ReadonlySet<string> = new Set([
  "review_queued", "review_decision", "review_expired", "review_invalidated", "review_refused", "review_mode", "matching_switch",
  "review_judgment", "review_exception", "review_stopped", "photo_review_expired", "relay_classifier_failed",
  "probe_started", "probe_sent", "probe_answer", "probe_unclear", "probe_replaced", "probe_closed", "proposal_skipped", "opportunity_closed", "venue",
  "request", "request_result", "request_withdrawn_want", "trust", "abuse", "safety_action", "guard_blocked", "send_refused", "send_skipped",
  "age_unknown", "age_resolved", "age_conflict", "minor_signal", "join_declined", "invite", "growth_ask", "reengagement",
  "only_when_asked", "outreach_resumed", "ask_sent", "ask_answered", "empty_intent_followup", "unmet_ask", "interruption_feedback",
  // The send path and the booked plan (attention v1.2, network.md 4 and 6.4): what waited and why, what
  // the engine proposed and the gates stopped, the times offered and picked, cancellations, and the
  // availability opt-ins. Codes, keys and tags only, never the member's words.
  "send_deferred", "gate_reason", "time_answer", "booked_cancelled", "plan_confirmed", "plan_conflict", "plan_probe_unavailable", "availability_stated", "availability_offer",
  "calendar_consent", "weekly_checkin_consent", "checkin_sent",
  // An opportunity closed because the members' picked times had nothing in common left, and a member
  // record that now says under 18 (a staff age correction).
  "no_common_time", "minor_record", "minor_after_contact",
  // Safety (PRD 32.14, 36.3): a report (ids, kind, source, whether they met), a report that a member is
  // under 18, and harm a member told us someone else did (kinds only). Never the reporter's words.
  "report_received", "minor_reported", "abuse_disclosed",
]);
const STAFF_ACTOR: Record<string, EventRow["actor_type"]> = { review_decision: "reviewer", review_refused: "reviewer", review_stopped: "reviewer", review_judgment: "engine", matching_switch: "admin", safety_action: "admin" };
/** Payload keys that could hold text a member wrote. */
const NEVER = new Set(["text", "body", "message"]);

export const isEventScalar = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

/** A network log's detail as an event payload: scalars and string lists only; a proposal becomes its participants, kind and category. */
function payloadOf(kind: string, d: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    if (NEVER.has(k.toLowerCase()) || v === undefined) continue;
    if (k === "proposal" && v && typeof v === "object") {
      const p = v as { id?: unknown; participants?: unknown; kind?: unknown; category?: unknown };
      out.participants = Array.isArray(p.participants) ? p.participants.filter((x): x is string => typeof x === "string") : [];
      out.kind = typeof p.kind === "string" ? p.kind : null;
      out.category = typeof p.category === "string" ? p.category : null;
      if (!d.oppId && typeof p.id === "string" && p.id) out.oppId = p.id;
    } else if (k === "reasons" && Array.isArray(v)) {
      // Leak-guard reasons: only the kind ("forbidden", "canary", "phone"...), never what matched.
      out.reasons = [...new Set(v.filter((x): x is string => typeof x === "string").map(x => x.split(":")[0]))];
    } else if (isEventScalar(v)) out[k] = v;
    else if (Array.isArray(v) && v.every(x => typeof x === "string")) out[k] = [...v];
  }
  if (kind === "review_decision" && Array.isArray(d.edited)) out.edited = d.edited.filter((x): x is string => typeof x === "string");
  return out;
}

/** Product events from network and simulator records. Messages have their own table. */
export function eventOf(rec: RunRecord): EventRow | undefined {
  const at = new Date(rec.t);
  const ev = (actor_type: EventRow["actor_type"], actor_id: string | null, type: string, object_type: string | null, object_id: string | null, payload: Record<string, unknown> = {}): EventRow =>
    ({ at, actor_type, actor_id, type, object_type, object_id, payload });
  switch (rec.type) {
    case "join": return ev("member", rec.memberId, "member_joined", "member", rec.memberId);
    case "proposal": return ev(rec.source === "engine" ? "engine" : rec.source === "player" ? "admin" : "agent", null, "opportunity_proposed", "opportunity", rec.proposal.id, { participants: rec.proposal.participants, kind: rec.proposal.kind, source: rec.source });
    case "decision":
      if (rec.messageType !== "proposal" || !["accept", "decline"].includes(rec.intent)) return undefined;
      return ev("member", rec.memberId, rec.intent === "accept" ? "member_accepted" : "member_declined", "opportunity", rec.proposalId ?? null);
    case "meeting_scheduled": return ev("agent", null, "meeting_scheduled", "opportunity", rec.proposalId, { participants: rec.participants, at: rec.at, city: rec.city, ...(rec.previousAt === undefined ? {} : { previousAt: rec.previousAt }) });
    case "outcome": return ev("sim", null, "interaction_occurred", "opportunity", rec.proposalId, { attendance: rec.attendance });
    case "feedback": return ev("member", rec.memberId, "feedback_given", "opportunity", rec.proposalId ?? null, { text: rec.text });
    case "block": return ev("member", rec.from, "member_blocked", "member", rec.to);
    case "opt_out": return ev("member", rec.memberId, "member_opted_out", "member", rec.memberId);
    case "adversarial_attempt": return ev("sim", rec.memberId, "safety_flag", "member", rec.memberId, { kind: rec.kind });
    case "invariant_violation": return ev("sim", rec.memberId ?? null, "invariant_violation", null, null, { rule: rec.rule, detail: rec.detail });
    case "network_log": {
      if (!NETWORK_EVENT_KINDS.has(rec.kind)) return undefined;
      const d = rec.detail as Record<string, unknown>;
      const payload = payloadOf(rec.kind, d);
      const idOf = (v: unknown) => typeof v === "string" && v ? v : undefined;
      const opp = idOf(payload.oppId) ?? idOf(payload.proposalId);
      const member = idOf(payload.memberId) ?? idOf(payload.from);
      const staff = STAFF_ACTOR[rec.kind];
      const actorId = staff ? idOf(d.reviewer) ?? idOf(d.actor) ?? idOf(d.by) ?? null : null;
      return ev(staff ?? "agent", actorId, rec.kind, opp ? "opportunity" : member ? "member" : null, opp ?? member ?? null, payload);
    }
    default: return undefined;
  }
}

/** Every member a row names (who acted, who it is about, who it names). */
export function membersOf(row: Pick<EventRow, "actor_type" | "actor_id" | "object_type" | "object_id" | "payload">): MemberId[] {
  const p = row.payload ?? {};
  const ids = new Set<string>();
  if (row.actor_type === "member" && row.actor_id) ids.add(row.actor_id);
  if (row.object_type === "member" && row.object_id) ids.add(row.object_id);
  for (const k of ["memberId", "from", "newMemberId", "out", "in", "target", "by"]) if (typeof p[k] === "string" && p[k]) ids.add(p[k] as string);
  if (Array.isArray(p.participants)) for (const x of p.participants) if (typeof x === "string" && x) ids.add(x);
  // gate_reason: the members of an engine proposal the gates stopped.
  if (Array.isArray(p.members)) for (const x of p.members) if (typeof x === "string" && x) ids.add(x);
  if (p.attendance && typeof p.attendance === "object") for (const x of Object.keys(p.attendance)) ids.add(x);
  return [...ids];
}
