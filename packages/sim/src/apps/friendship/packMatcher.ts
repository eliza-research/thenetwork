// friendshipPack in the simulator: the snapshot becomes an engine World with friendshipPack, availability
// evidence comes from what the Network knows (stated free slots, this week's check-in, attended and
// accepted times), and the pack's weekly planner (packs/friendship/planner.ts, built on the shared plans
// planner) returns crew sessions, crew offers, "same table again" repeats and new plans, which map
// one-to-one onto harness proposals. Reads only the snapshot.
import type { City, MemberId } from "@thenetwork/core";
import { CITY_TZ, DAY, canBeMatched } from "@thenetwork/core";
import { runEngine } from "@thenetwork/engine/src/engine.ts";
import type { EngineProposal } from "@thenetwork/engine/src/types.ts";
import { resolveConfig } from "@thenetwork/engine/src/config.ts";
import { localEmbed } from "@thenetwork/engine/src/embed.ts";
import { activityAllAges, venueAllAges } from "@thenetwork/engine/src/packs/network/activities.ts";
import { localParts } from "@thenetwork/core";
import {
  DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS, SLOT_TIME, friendshipInfo, friendshipPack, hoodForCity, planFriendshipWeek,
  type FriendshipPlan, type FriendshipPolicy,
} from "@thenetwork/engine/src/packs/friendship/index.ts";
import type { PlanEvidence } from "@thenetwork/engine/src/plans.ts";
import type { PlansConfig } from "@thenetwork/engine/src/config.ts";
import type { EngineInput } from "@thenetwork/engine/src/types.ts";
import { World } from "@thenetwork/engine/src/world.ts";
import { FRIEND_ACTIVITIES, SLOTS } from "./persona.ts";
import { slotTime, type FriendshipSnapshot } from "./snapshot.ts";
import { NYC_TZ } from "./persona.ts";
import { friendshipVenuesForCity, rosterAge, teenSlotAllowed, type FriendshipMatcher, type FriendshipProposal } from "./world.ts";
import { teenShape } from "../../teen.ts";

export function slotIndexOf(t: number, tz = NYC_TZ): number {
  const lp = localParts(t, tz);
  const day = (lp.weekday + 1) % 7;
  let best = -1, bd = Infinity;
  SLOTS.forEach((s, k) => { const st = SLOT_TIME[s]; if (st.day !== day) return; const d = Math.abs(st.hour - lp.hour); if (d < bd) { bd = d; best = k; } });
  return best;
}

export function engineInputOf(s: FriendshipSnapshot): EngineInput {
  return {
    now: s.now, members: s.members, facets: s.facets, intents: s.intents, presence: s.presence, edges: s.edges, recentProposals: [], interactions: s.interactions, feedback: s.feedback, safetyHolds: s.safetyHolds,
    ...(s.teenIntros ? { teenIntros: true } : {}),
  };
}

const TEEN_SLOTS = (["sat_am", "sat_pm", "sun_am", "sun_pm"] as const).map(s => SLOTS.indexOf(s));
const TEEN_ACTIVITIES = new Map<string, (typeof FRIEND_ACTIVITIES)[number]>();
for (const a of FRIEND_ACTIVITIES) if (activityAllAges(a) && a.dayparts.includes("weekend_day")) for (const t of a.tags) if (!TEEN_ACTIVITIES.has(t)) TEEN_ACTIVITIES.set(t, a);
const teenOptions = (durationMin: number): number[] => TEEN_SLOTS.filter(k => teenSlotAllowed(k, durationMin));

function teenVenueOf(activityId: string, homeArea: string | undefined, city: City = "nyc") {
  const home = hoodForCity(city, homeArea);
  if (!home) return undefined;
  const at = friendshipVenuesForCity(city).filter(v => venueAllAges(v) && v.activities.includes(activityId));
  return at.find(v => hoodForCity(city, v.area)?.id === home.id) ?? at.find(v => hoodForCity(city, v.area)?.zone === home.zone);
}

export function teenProposalOf(p: EngineProposal, s: FriendshipSnapshot): FriendshipProposal | null {
  const city: City = s.members[0]?.homeCity ?? "nyc";
  const pair = p.participants.length === 2;
  const shape: Omit<FriendshipProposal, "activity" | "venueHood" | "options"> = {
    kind: pair ? "partner" : "plan", invited: [...p.participants], alternates: [...p.alternates], quorum: pair ? 2 : 3, category: p.category,
    generator: p.generator, ...(p.format !== undefined ? { format: p.format } : {}), roles: { ...p.roles },
    ...(p.via !== undefined ? { via: p.via } : {}), ...(p.anchor ? { anchor: { type: p.anchor.type, id: p.anchor.id } } : {}),
  };
  const tag = p.anchor?.type === "interest" ? p.anchor.id : undefined;
  const activity = tag ? TEEN_ACTIVITIES.get(tag) : undefined;
  const options = activity ? teenOptions(activity.durationMin) : [];
  const first = [...p.participants].sort()[0];
  const venue = activity ? teenVenueOf(activity.id, s.presence.find(x => x.memberId === first && x.type === "home")?.areas[0], city) : undefined;
  const venueHood = venue ? hoodForCity(city, venue.area) : undefined;
  if (activity && options.length && venue && venueHood) return { ...shape, activity: activity.id, venueHood: venueHood.id, venueId: venue.id, options };
  return teenShape("friendship", [...p.participants, ...p.alternates], shape).laneOk ? null : { ...shape, activity: p.anchor?.id ?? "", venueHood: "", options: [] };
}

export function friendshipTeenMatcher(base: FriendshipMatcher = friendshipPackMatcher()): FriendshipMatcher {
  return {
    name: `${base.name}+teen`,
    async propose(ctx) {
      const out = [...await base.propose(ctx)];
      const s = ctx.snapshot;
      const members = new Map(s.members.map(m => [m.id, m]));
      const minor = (id: MemberId) => !canBeMatched(members.get(id)?.age);
      const taken = new Set<MemberId>(out.flatMap(p => {
        const roster = [...p.invited, ...p.alternates, ...(p.hostId !== undefined ? [p.hostId] : [])];
        return roster.some(minor) ? roster : [];
      }));
      const { proposals } = await runEngine(engineInputOf(s), { seed: ctx.week + 1 }, { pack: friendshipPack });
      for (const p of proposals) {
        const roster = [...p.participants, ...p.alternates];
        if (!roster.some(minor)) continue;
        const proposal = teenProposalOf(p, s);
        if (!proposal) continue;
        if (rosterAge(s, members, roster, proposal, ctx.week).ruleOk) {
          if (roster.some(id => taken.has(id))) continue;
          for (const id of roster) taken.add(id);
        }
        out.push(proposal);
      }
      return out;
    },
  };
}

export function evidenceOf(w: World, s: FriendshipSnapshot): Map<MemberId, PlanEvidence> {
  const city: City = s.members[0]?.homeCity ?? "nyc";
  const tz = CITY_TZ[city];
  const info = friendshipInfo(w);
  const hist = new Map<MemberId, { at: number; outcome: "accepted" | "attended" | "declined_time" }[]>();
  for (const r of s.interactions) if (r.outcome === "completed") for (const id of r.participants) { if (!hist.has(id)) hist.set(id, []); hist.get(id)!.push({ at: r.at, outcome: "attended" }); }
  const out = new Map<MemberId, PlanEvidence>();
  for (const id of w.ids) {
    const fi = info.get(id)!;
    const ci = s.checkIns[id];
    const ev: PlanEvidence = { memberId: id, tz, quietHours: [22, 8], standing: fi.standing, history: hist.get(id) ?? [] };
    if (ci) {
      const weekStart = s.now - 9 * 3600_000;
      ev.stated = { windows: ci.map(sl => { const t = slotTime(s.week, SLOTS.indexOf(sl), tz); return { start: t - 30 * 60_000, end: t + 4 * 3600_000 }; }), at: s.now, until: weekStart + 7 * DAY };
    }
    if (!ev.standing?.length && !ev.history?.length && !ev.stated) continue;
    out.set(id, ev);
  }
  return out;
}

const PLAN_GENERATOR: Record<FriendshipPlan["source"], string> = { new: "plan", partner: "plan", repeat: "friendship_repeat", crew_session: "crew", crew_offer: "crew" };

export function planToProposal(p: FriendshipPlan, city: City = "nyc"): FriendshipProposal | null {
  const tz = CITY_TZ[city];
  const options = [...new Set(p.options.map(o => slotIndexOf(o.start, tz)).filter(k => k >= 0))];
  if (!options.length) return null;
  const vh = hoodForCity(city, p.place.area);
  if (!vh) return null;
  const seats = [...p.invited, ...p.alternates, ...(p.hostId !== undefined ? [p.hostId] : [])];
  return {
    kind: p.source === "new" ? "plan" : p.source, invited: [...p.invited], alternates: [...p.alternates], activity: p.activityId,
    venueHood: vh.id, ...(p.venueId ? { venueId: p.venueId } : {}), options, quorum: p.quorum, ...(p.crewId ? { crewId: p.crewId } : {}),
    category: p.category, generator: PLAN_GENERATOR[p.source], format: p.partner ? "one_to_one" : "small_group",
    roles: Object.fromEntries(seats.map(id => [id, id === p.hostId ? "host" : p.partner ? "peer" : "guest"])), ...(p.hostId !== undefined ? { hostId: p.hostId } : {}),
    times: [p.window, ...p.options].map(t => ({ start: t.start, end: t.end })),
    anchor: p.eventId !== undefined ? { type: "event", id: p.eventId } : { type: "interest", id: p.activityId },
  };
}

export function friendshipPackMatcher(o: { policy?: Partial<FriendshipPolicy>; pcfg?: Partial<PlansConfig>; name?: string } = {}): FriendshipMatcher {
  const known = (label: string, value: object | undefined, defaults: object) => {
    for (const k of Object.keys(value ?? {})) if (!Object.hasOwn(defaults, k)) throw new Error(`friendshipPackMatcher: unknown ${label} knob "${k}"`);
  };
  known("option", o, { policy: 1, pcfg: 1, name: 1 });
  known("policy", o.policy, DEFAULT_FRIENDSHIP_POLICY);
  known("pcfg", o.pcfg, FRIENDSHIP_PLANS);
  const pol: FriendshipPolicy = { ...DEFAULT_FRIENDSHIP_POLICY, ...(o.policy ?? {}) };
  const pcfg: PlansConfig = { ...FRIENDSHIP_PLANS, ...(o.pcfg ?? {}) };
  return {
    name: o.name ?? "friendship-pack",
    propose(ctx) {
      const s = ctx.snapshot;
      const city: City = s.members[0]?.homeCity ?? "nyc";
      const tz = CITY_TZ[city];
      const w = new World(engineInputOf(s), resolveConfig({ seed: ctx.week + 1, ...(city !== "nyc" ? { cities: [city] } : {}) }), localEmbed, friendshipPack);
      const lastPlannedAt = new Map(Object.entries(s.lastPlannedAt));
      const week = planFriendshipWeek(w, { now: s.now, city, tz, evidence: evidenceOf(w, s), venues: friendshipVenuesForCity(city), crews: s.crews.filter(c => !c.handedOff), outcomes: s.outcomes, offered: s.offered, lastPlannedAt }, pol, pcfg);
      const out: FriendshipProposal[] = [];
      for (const p of week.sessions) { const x = planToProposal(p, city); if (x) out.push(x); }
      for (const { crew, first } of week.offers) { const x = planToProposal(first, city); if (x) out.push({ ...x, kind: "crew_offer", crew }); }
      for (const p of week.repeats) { const x = planToProposal(p, city); if (x) out.push(x); }
      for (const p of week.plans) {
        const x = planToProposal(p, city);
        if (!x) continue;
        if (pol.openTable && !p.partner) out.push({ ...x, invited: [...x.invited, ...x.alternates], alternates: [], maxSeats: p.size.max, split: pol.split });
        else out.push(x);
      }
      for (const p of week.partners) { const x = planToProposal(p, city); if (x) out.push(x); }
      return out;
    },
  };
}
