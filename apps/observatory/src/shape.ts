import { fullStaffView } from "../../../packages/core/src/generated/staffPermissions.ts";
import type { ObsDelta, ObsFeedItem, ObsMember, ObsOpportunity, ObsState, StaffRole } from "./types.ts";

export type ViewClass = "full" | "counts";

export const viewClass = (roles: ReadonlySet<StaffRole>): ViewClass => fullStaffView([...roles]) ? "full" : "counts";

const RESOLVED = new Set(["COMPLETED", "FEEDBACK_COLLECTED", "ABANDONED"]);

export function stripOracle(o: ObsOpportunity, truth: boolean): ObsOpportunity {
  if (!o.oracle || truth || RESOLVED.has(o.state) || o.oracle.unsafe) return o;
  const { oracle: _, ...rest } = o;
  return rest;
}

export const anonName = (id: string) => `Member ${id.replace(/^.*[:-]/, "").slice(-4) || id.slice(-4)}`;

export function countsMember(m: ObsMember): ObsMember {
  const { age: _a, minor: _m, ageUnknown: _u, trust: _t, occupation: _o, controlled: _c, declined: _d, weekly: _w, calendar: _k, community: _g, ...rest } = m;
  return { ...rest, name: anonName(m.id) } as ObsMember;
}

export function countsOpp(o: ObsOpportunity): ObsOpportunity {
  const { feedback: _f, booked, review, ...rest } = o;
  // The booked plan's per-member maps say when the plan reached each member and who
  // called it off, when, and whether they told us or dropped out silently. A counts-only
  // role gets that a plan is booked and its opt-out window, not a member's behaviour.
  const safeBooked = booked ? { booked: { at: booked.at, optOutHours: booked.optOutHours, told: {}, cancelled: {} } } : {};
  if (!review) return { ...rest, ...safeBooked, explanations: {}, objective: "" };
  const { note: _n, judgeExplanation: _j, reviewer: _r, ...safeReview } = review;
  return { ...rest, ...safeBooked, review: safeReview, explanations: {}, objective: "" };
}

const countsFeedText: Record<ObsFeedItem["kind"], string> = {
  join: "a member joined the Network", message: "Message activity", proposal: "Opportunity proposed",
  invite: "Invitation sent", accept: "A member accepted", decline: "A member declined",
  meeting: "Meeting scheduled", outcome: "Meeting outcome recorded", feedback: "a member gave feedback",
  block: "Block recorded", opt_out: "A member opted out", engine: "Engine run",
  adversarial: "Safety event recorded", invariant: "Invariant violation", error: "An error occurred",
  scenario: "Scenario event", game: "Simulation event", skip: "Opportunity skipped",
  probe: "Availability check", request: "Request updated", trust: "Member status updated",
  growth: "Growth activity", review: "Review updated", guard: "Leak guard intervened", config: "Settings updated",
};

function countsFeedLine(f: ObsFeedItem): string {
  if (f.kind === "outcome" && /^Meeting happened \(\d+ showed\)$/.test(f.text)) return f.text;
  if (f.kind === "game" && /^World ready: \d+ members, \d+ known connections\. Press play\.$/.test(f.text)) return f.text;
  if (f.kind === "engine") {
    const run = /^engine-v1 · [A-Z0-9_+ -]+: (\d+) (?:candidates proposed|proposals) from (\d+)\b/.exec(f.text);
    if (run) return `Engine proposed ${run[1]} of ${run[2]} candidates`;
    const shadow = /^Shadow run \(engine-v1, nothing sent\): (\d+) proposals\b/.exec(f.text);
    if (shadow) return `Shadow run with ${shadow[1]} proposals, none sent`;
  }
  const count = f.members?.length ?? 0;
  return count > 1 ? `${countsFeedText[f.kind]} (${count} members)` : countsFeedText[f.kind];
}

function countsFeed(items: ObsFeedItem[]): ObsFeedItem[] {
  return items.map(f => ({ ...f, text: countsFeedLine(f) }));
}

export function shapeState(s: ObsState, cls: ViewClass, truth: boolean): ObsState {
  const out: ObsState = { ...s, opportunities: s.opportunities.map(o => stripOracle(o, truth)) };
  if (!truth) delete out.truth;
  if (cls === "full") return out;
  delete out.truth;
  return {
    ...out, members: s.members.map(countsMember), opportunities: out.opportunities.map(countsOpp),
    feed: countsFeed(s.feed), ...(s.game ? { game: { ...s.game, prompts: [] } } : {}),
  };
}

export function shapeDelta(d: ObsDelta, cls: ViewClass, truth: boolean): ObsDelta {
  const out: ObsDelta = d.opportunities ? { ...d, opportunities: d.opportunities.map(o => stripOracle(o, truth)) } : { ...d };
  if (cls === "full") return out;
  if (out.members) out.members = out.members.map(countsMember);
  if (out.opportunities) out.opportunities = out.opportunities.map(countsOpp);
  if (out.feed) out.feed = countsFeed(out.feed);
  if (out.game) out.game = { ...out.game, prompts: [] };
  return out;
}
