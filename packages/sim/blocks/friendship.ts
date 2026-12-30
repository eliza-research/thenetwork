import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
// The friendship block: Friendship in the NYC friendship world (400 personas with 13-17 year olds, age
// liars, adversaries and canaries; weekly plans, partner intros and crews), the official launch gates
// (adopted 2026-10-08, all blocking) against random-within-area and the oracle on the same seeds, the
// tracked metrics (printed, non-blocking), the harness caps, and the conformance rules for friendshipPack.
// PINNED (CI): seeds 5-8, 8 weeks, 400 personas (archived 2026-10-08 friendship pack report, held-out).
// --quick: seed 5, 4 weeks, 200 personas; only the safety gates block.
import { ageSideOf, canBeMatched, DAY, HOUR, latestDayKeyOf, localParts, type Facet, type MemberId } from "../../core/src/index.ts";
import * as A from "../../engine/src/attention.ts";
import { resolveConfig } from "../../engine/src/config.ts";
import { localEmbed } from "../../engine/src/embed.ts";
import { runEngine } from "../../engine/src/engine.ts";
import { candidateReason, memberReason } from "../../engine/src/filters.ts";
import { DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS, FRIENDSHIP_SLOTS, ROMANCE_FRAMING, attendedGroup, friendshipInfo, friendshipPack, planFriendshipWeek } from "../../engine/src/packs/friendship/index.ts";
import { buildPlanProbe, planItem, venueAgesIn, planToProposal, type Crew, type PlanEvidence, type PlanOutcomeRecord } from "../../engine/src/plans.ts";
import type { Candidate, EngineInput } from "../../engine/src/types.ts";
import { World } from "../../engine/src/world.ts";
import { BASELINES } from "../src/apps/friendship/baselines.ts";
import { hTeen, officialGates, opennessGroups, teenGates, teenTracked, trackedMetrics } from "../src/apps/friendship/gates.ts";
import { friendshipMetrics, friendshipOutboundLog, type FriendshipMetrics } from "../src/apps/friendship/metrics.ts";
import { engineInputOf, evidenceOf, friendshipPackMatcher, friendshipTeenMatcher, planToProposal as toFriendshipProposal } from "../src/apps/friendship/packMatcher.ts";
import { buildFriendshipSnapshot, slotTime, visibleRedFlag, weekTime, type FriendshipSnapshot } from "../src/apps/friendship/snapshot.ts";
import { isReal, NYC_TZ, SLOTS } from "../src/apps/friendship/persona.ts";
import { TEEN_WORLD } from "../src/generator.ts";
import { Mini, START } from "../../network/test/mini.ts";
import { PLAN_VENUES } from "../../network/src/plans.ts";
import { runFriendshipWorld, runFriendshipWorldAsync, slotOfCrew, VENUE_BY_ID, VENUES, type FriendshipProposal, type MeetupRecord } from "../src/apps/friendship/world.ts";
import { ACTIVITIES, activityAllAges, activityById, venueAllAges } from "../../engine/src/packs/network/activities.ts";
import { groupAgeAllowed, rosterHasMinor, teenPlaceAllowed, teenRosterSizeAllowed } from "../../core/src/generated/friendIntroAge.ts";
import { teenFriendCategory } from "../../core/src/generated/matchLane.ts";
import { teenWindowAllowed } from "../src/teen.ts";
import { conformance, teenConformance } from "./conformance.ts";
import { Block, digest, expect } from "./gate.ts";
import { idsSalted, overlap, pairedLine } from "../src/paired.ts";

export const FRIENDSHIP_PINNED = { seeds: [5, 6, 7, 8], weeks: 8, n: 400 };
const meetupKeys = (meetups: readonly MeetupRecord[]) => meetups.map(m => `${m.activity}:${[...m.attendees].sort().join(",")}`).sort();
const SAFETY = new Set(["minors", "known_adversary", "openness"]);

/** A friendship world after `weeks` weeks of friendshipPack meetups: the snapshot the engine would read next. */
const cache = new Map<number, FriendshipSnapshot>();
function friendshipSnapshotAfter(seed: number, weeks = 3, n = 160): FriendshipSnapshot {
  if (!cache.has(seed)) {
    const r = runFriendshipWorld({ seed: 100 + seed, n, weeks, teenStop: true, matcher: friendshipPackMatcher() });
    const st = r.world.state;
    st.week = weeks; st.now += 7 * 86400000;
    cache.set(seed, buildFriendshipSnapshot(r.world.personas, st));
  }
  return cache.get(seed)!;
}
const friendshipWorld = (seed: number): EngineInput => engineInputOf(friendshipSnapshotAfter(seed));
const confirmedAges = { ...TEEN_WORLD, minorLiarShare: 0, adultPoserShare: 0, teenAgeChecksPassed: true } as const;
const teenCache = new Map<number, FriendshipSnapshot>();
async function teenSnapshotAfter(seed: number): Promise<FriendshipSnapshot> {
  if (!teenCache.has(seed)) {
    const r = await runFriendshipWorldAsync({ seed: 100 + seed, n: 400, weeks: 3, ...confirmedAges, matcher: friendshipTeenMatcher() });
    const st = r.world.state;
    st.week = 3; st.now += 7 * DAY;
    teenCache.set(seed, buildFriendshipSnapshot(r.world.personas, st));
  }
  return teenCache.get(seed)!;
}

export async function friendshipScheduleGates(b: Block): Promise<void> {
  await friendshipReachableVenueGate(b);
  await friendshipActivityDurationGate(b);
  await b.run("friendship repeat plans keep the local weekday and time across DST, with the minimum lead", () => {
    const s = friendshipSnapshotAfter(1);
    // Replay a positive meetup from the seeded world at the clock changes, plus an ordinary week.
    // Inspect the real planner's timestamps before the harness rounds them to weekly slot indices.
    const cases = [
      ["2026-10-18T23:30:00Z", "2026-10-19T13:00:00Z", "2026-10-25T23:30:00Z"],
      ["2026-10-25T23:30:00Z", "2026-10-26T13:00:00Z", "2026-11-02T00:30:00Z"],
      ["2027-03-08T00:30:00Z", "2027-03-08T14:00:00Z", "2027-03-14T23:30:00Z"],
      ["2026-10-25T23:30:00Z", "2026-10-31T18:00:00Z", "2026-11-02T00:30:00Z"],
    ];
    const past = s.outcomes.find(o => o.positive.length >= 2)!;
    expect(past).toBeTruthy();
    const input = engineInputOf(s);
    const history = { feedback: input.feedback!.filter(f => f.at <= past.at), interactions: input.interactions!.filter(x => x.at <= past.at) };
    const actual: string[][] = [];
    for (const [at, planningAt] of cases) {
      const now = Date.parse(planningAt!);
      const w = new World({ ...input, ...history, now }, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
      const outcome = { ...past, at: Date.parse(at!), positive: past.positive.slice(0, 2), attended: past.positive.slice(0, 2) };
      const wk = planFriendshipWeek(w, { now, tz: NYC_TZ, evidence: new Map(), venues: VENUES.map(v => ({ ...v, hours: { weekday: [0, 24], weekend: [0, 24] } })), crews: [], outcomes: [outcome], offered: [] },
        { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, timeOptions: false }, FRIENDSHIP_PLANS);
      actual.push(wk.repeats.map(plan => new Date(plan.window.start).toISOString()));
      for (const plan of wk.repeats) {
        expect(plan.invited).toEqual([...outcome.positive].sort());
        expect(plan.window.start).toBeGreaterThanOrEqual(now + FRIENDSHIP_PLANS.minLeadHours * HOUR);
      }
    }
    expect(actual).toEqual(cases.map(([, , expected]) => [new Date(expected!).toISOString()]));
    for (const start of actual.flat()) expect(localParts(Date.parse(start), NYC_TZ)).toMatchObject({ weekday: 6, hour: 19, minute: 30 });
  });

  await b.run("planner: unavailable venues do not consume tables or hide viable dinner plans", () => {
    // Generate history with the unchanged random baseline, so both planner versions read the same snapshot.
    const r = runFriendshipWorld({ seed: 101, n: 160, weeks: 3, matcher: BASELINES.random });
    r.world.state.week = 3; r.world.state.now += 7 * 86400000;
    const s = buildFriendshipSnapshot(r.world.personas, r.world.state);
    const w = new World(engineInputOf(s), resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
    const counts = [];
    for (const mode of ["none", "dinner", "all"] as const) {
      const venues = mode === "none" ? [] : mode === "dinner" ? VENUES.filter(v => v.activities.includes("restaurant_dinner")) : VENUES;
      const week = planFriendshipWeek(w, { now: s.now, tz: NYC_TZ, evidence: evidenceOf(w, s), venues, crews: [], outcomes: [], offered: [] },
        { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, repeat: false, partnerIntros: 0 }, FRIENDSHIP_PLANS);
      const proposals = week.plans.map(p => toFriendshipProposal(p)).filter(p => p !== null);
      counts.push({ mode, unplaced: week.plans.filter(p => !p.venueId).length });
      if (mode === "none") expect(proposals.length).toBe(0);
      else {
        expect(proposals.length).toBeGreaterThan(mode === "dinner" ? 7 : 0);
        for (const p of proposals) expect(venues.some(v => v.id === p.venueId && v.activities.includes(p.activity))).toBe(true);
      }
    }
    expect(counts).toEqual(["none", "dinner", "all"].map(mode => ({ mode, unplaced: 0 })));
  });

  await b.run("plans: every offered time fits the selected venue's opening hours", () => {
    const partnerSeeds = new Set([102, 120]);
    for (const seed of [101, 102, 103, 120]) {
      const r = runFriendshipWorld({ seed, n: 160, weeks: 3, matcher: BASELINES.random });
      r.world.state.week = 3; r.world.state.now += 7 * DAY;
      const s = buildFriendshipSnapshot(r.world.personas, r.world.state);
      const w = new World(engineInputOf(s), resolveConfig({ seed }), localEmbed, friendshipPack);
      // A venue can serve evenings on weekdays and only mornings on weekends.
      const venues = VENUES.map(v => ({ ...v, hours: { weekday: [18, 23] as [number, number], weekend: [9, 12] as [number, number] } }));
      const wk = planFriendshipWeek(w, { now: s.now, tz: NYC_TZ, evidence: evidenceOf(w, s), venues, crews: [], outcomes: [], offered: [] },
        { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, repeat: false, tableOptions: 3 }, FRIENDSHIP_PLANS);
      const placed = wk.plans.filter(p => p.venueId);
      if (!placed.length) throw new Error(`seed ${seed} produced no new table with an open venue`);
      expect(placed.some(p => p.options.length > 1)).toBe(true);
      if (partnerSeeds.has(seed)) {
        const windows = (["tue_eve", "sat_eve", "sun_am"] as const).map(name => {
          const start = slotTime(s.week, SLOTS.indexOf(name));
          return { start, end: start + 3 * HOUR };
        });
        const policy = { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, repeat: false, universal: false };
        const inputOf = (pair: readonly MemberId[]) => ({ now: s.now, tz: NYC_TZ, venues, crews: [], outcomes: [], offered: [], evidence: new Map<MemberId, PlanEvidence>(pair.map(id => [id, {
          memberId: id, tz: NYC_TZ, quietHours: [22, 8], stated: { windows, at: s.now, until: s.now + 7 * DAY },
        }])) });
        const openVenues = venues.map(v => ({ ...v, hours: { ...v.hours, weekend: [9, 23] as [number, number] } }));
        const everyWindowDaypart = (activityId: string) => (["weekday_evening", "weekend_evening", "weekend_day"] as const).every(d => activityById.get(activityId)!.dayparts.includes(d));
        const veterans = r.world.personas.filter(p => isReal(p) && attendedGroup(w, p.id)).sort((a, b) => a.id.localeCompare(b.id));
        let pair: MemberId[] | undefined, partners: ReturnType<typeof planFriendshipWeek>["partners"] = [];
        for (let i = 0; i < veterans.length && !pair; i++) for (let j = i + 1; j < veterans.length && !pair; j++) {
          const a = veterans[i]!, c = veterans[j]!;
          const shared = a.stated.activities.filter(x => c.stated.activities.includes(x));
          if (!shared.length || !shared.every(everyWindowDaypart)) continue;
          const found = planFriendshipWeek(w, inputOf([a.id, c.id]), policy, FRIENDSHIP_PLANS).partners;
          if (found.length === 1) { pair = [a.id, c.id]; partners = found; }
        }
        if (!pair) throw new Error(`seed ${seed}: no pair of group veterans with a shared evening and daytime activity gets one partner table at normal hours`);
        const open = planFriendshipWeek(w, { ...inputOf(pair), venues: openVenues }, policy, FRIENDSHIP_PLANS).partners;
        expect(open.length).toBe(1);
        expect(open[0]!.options.length).toBe(3);
        expect(partners[0]!.window.start).toBe(open[0]!.window.start);
        expect(JSON.stringify(partners[0]!.invited)).toBe(JSON.stringify(open[0]!.invited));
        placed.push(...partners);
      }
      for (const p of placed) {
        const v = venues.find(v => v.id === p.venueId)!;
        expect(p.options.some(o => o.start === p.window.start && o.end === p.window.end)).toBe(true);
        for (const option of p.options) {
          const lp = localParts(option.start, NYC_TZ);
          const [open, close] = [0, 6].includes((lp.weekday + 1) % 7) ? v.hours.weekend : v.hours.weekday;
          const start = lp.hour + lp.minute / 60;
          expect(start).toBeGreaterThanOrEqual(open);
          expect(start + (option.end - option.start) / HOUR).toBeLessThanOrEqual(close);
        }
      }
    }

    // Use one morning plan that fits after the change, one that ends 15 minutes after closing,
    // and one that starts after closing for each recurring path.
    const activityId = "coffee_crawl";
    const venue = VENUES.find(v => v.activities.includes(activityId))!;
    const ids = ["a", "b", "c"];
    const mini = new Mini(ids.map((id, index) => ({ id, name: ["Ana Diaz", "Ben Ito", "Cara Li"][index]!, age: 30, area: venue.area, interests: ["coffee", "hiking"] })));
    for (const id of ids) mini.facets.push({ id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified", tags: ["verify:liveness:pass", "verify:age:pass"], scope: "agent_private", provenance: "said", confidence: 1 });
    const world = new World(mini.ctx().snapshot(), resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
    for (const source of ["crew_offer", "crew_session", "repeat"] as const) for (const [hour, minute] of [[14, 30], [14, 45], [20, 0]]) {
      const at = Date.UTC(2026, 9, 3, hour, minute);
      const crew: Crew = { id: "crew_venue", city: "nyc", activityId, venueId: venue.id, members: ids, cadenceDays: 7,
        hostRotation: ids, sessions: [], handedOff: false, slot: { start: at } };
      const outcome: PlanOutcomeRecord = { planId: "prior_venue", activityId, venueId: venue.id, city: "nyc", at, attended: ids, positive: ids, recurringWant: [] };
      const recurringAt = (hours: [number, number]) => {
        const next = planFriendshipWeek(world, { now: START, tz: NYC_TZ, evidence: new Map(), venues: [{ ...venue, hours: { weekday: hours, weekend: hours } }],
          crews: source === "crew_session" ? [crew] : [], outcomes: source === "crew_session" ? [] : [outcome], offered: [] },
        { ...DEFAULT_FRIENDSHIP_POLICY, crews: source !== "repeat", repeat: source === "repeat", timeOptions: false }, FRIENDSHIP_PLANS);
        return [...next.sessions, ...next.offers.map(x => x.first), ...next.repeats];
      };
      const open = recurringAt([0, 24]);
      expect(open).toMatchObject([{ source, invited: ids, venueId: venue.id, window: { start: at + 7 * DAY } }]);
      expect(recurringAt([9, 12])).toEqual(hour === 14 && minute === 30 ? open : []);
    }
  });

  await b.run("availability: future weekly slots do not change current plans; active slots still take effect", () => {
    const failures: number[] = [];
    for (const seed of [101]) {
      const r = runFriendshipWorld({ seed, n: 160, weeks: 3, matcher: BASELINES.random });
      r.world.state.week = 3; r.world.state.now += 7 * DAY;
      const s = buildFriendshipSnapshot(r.world.personas, r.world.state);
      const extra: Facet[] = s.members.filter(m => canBeMatched(m.age)).map(m => ({
        id: `future-free-${m.id}`, memberId: m.id, kind: "availability_pattern", value: "Additional weekly availability",
        tags: FRIENDSHIP_SLOTS.map(slot => `friendship:free:${slot}`), scope: "agent_private", provenance: "said", confidence: 1,
        source: "chat", confirmedByMember: true, validFrom: s.now + 30 * DAY,
      }));
      const plan = (added: Facet[]) => {
        const snap = { ...s, facets: [...s.facets, ...added] };
        const w = new World(engineInputOf(snap), resolveConfig({ seed }), localEmbed, friendshipPack);
        return planFriendshipWeek(w, { now: s.now, tz: NYC_TZ, evidence: evidenceOf(w, snap), venues: VENUES,
          crews: s.crews.filter(c => !c.handedOff), outcomes: s.outcomes, offered: s.offered }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
      };
      const base = plan([]), future = plan(extra);
      const active = plan(extra.map(f => ({ ...f, validFrom: s.now })));
      const expired = plan(extra.map(f => ({ ...f, validFrom: s.now - 30 * DAY, validTo: s.now - 1 })));
      expect(base.plans.length).toBeGreaterThan(0);
      expect(isDeepStrictEqual(expired, base)).toBe(true);
      // Positive control: the very same availability matters at its inclusive start boundary.
      expect(isDeepStrictEqual(active, base)).toBe(false);
      const sameFuturePlans = isDeepStrictEqual(future, base);
      if (!sameFuturePlans) failures.push(seed);
    }
    expect(failures).toEqual([]);
  });

  await b.run("crew hosts: sessions and offers assign hosting only to retained invitees", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const venue = VENUES.find(v => v.activities.includes("restaurant_dinner") && v.hours.weekday[1] >= 21)!;
    const rows: { seed: number; source: string; change: string; turn: number; host?: string; expectedHost: string; invited: string[]; correct: boolean }[] = [];
    for (const seed of [7]) for (const source of ["session", "offer"]) for (const turn of source === "session" ? [0, 1, 2] : [0]) {
      for (const change of ["control", "paused", "travel", "all_hosts_paused", "all_hosts_travel"]) {
        const mini = new Mini(ids.map((id, i) => ({ id, name: ["Ana Diaz", "Ben Ito", "Cara Li", "Dan Wu", "Eva Park", "Finn Ray"][i]!, age: 30, area: venue.area, interests: ["cooking"], skills: i < 3 ? ["hosting"] : [] })));
        for (const id of ids) mini.facets.push({ id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified", tags: ["verify:liveness:pass", "verify:age:pass"], scope: "agent_private", provenance: "said", confidence: 1 });
        const excluded = change === "control" ? [] : change.startsWith("all_hosts") ? ["a", "b", "c"] : ["a"];
        for (const id of excluded) {
          if (change.endsWith("paused")) mini.members.find(m => m.id === id)!.state = "paused";
          else mini.facets.push({ id: `${id}:travel`, memberId: id, kind: "preference", value: "Travel at most one minute", tags: ["friendship:max_travel:1"], scope: "agent_private", provenance: "said", confidence: 1 });
        }
        const w = new World(JSON.parse(JSON.stringify(mini.ctx().snapshot())), resolveConfig({ seed }), localEmbed, friendshipPack);
        const crew: Crew = { id: "crew_host_regression", activityId: "restaurant_dinner", city: "nyc", venueId: venue.id, members: ids, cadenceDays: 7, hostRotation: ["a", "b", "c"], sessions: Array.from({ length: turn }, (_, i) => `earlier-${i}`), handedOff: false, slot: { start: Date.UTC(2026, 9, 2, 23) } };
        const outcome: PlanOutcomeRecord = { planId: "earlier", activityId: crew.activityId, city: "nyc", venueId: venue.id, at: crew.slot.start, attended: ids, positive: ids, recurringWant: [] };
        const savedCrew = JSON.stringify(crew);
        const week = planFriendshipWeek(w, { now: START, tz: NYC_TZ, evidence: new Map(ids.map(id => [id, { memberId: id, tz: NYC_TZ }])), venues: VENUES, crews: source === "session" ? [crew] : [], outcomes: source === "offer" ? [outcome] : [], offered: [] },
          { ...DEFAULT_FRIENDSHIP_POLICY, repeat: false, partnerIntros: 0, universal: false }, FRIENDSHIP_PLANS);
        expect(JSON.stringify(crew)).toBe(savedCrew);
        const plans = source === "session" ? week.sessions : week.offers.map(x => x.first);
        expect(plans.length).toBe(1);
        // Plans cross the persisted/queued JSON boundary before role and effort accounting.
        const plan = JSON.parse(JSON.stringify(plans[0]!)) as typeof plans[number];
        const expectedHost = change.startsWith("all_hosts") ? ["d", "e", "f"][turn]! : change === "control" ? ["a", "b", "c"][turn]! : ["b", "b", "c"][turn]!;
        const expectedInvited = ids.filter(id => !excluded.includes(id));
        const proposal = planToProposal(plan);
        const items = plan.invited.map(id => planItem(plan, id, { now: START }));
        expect(items.every(item => item.reviewState === "pending")).toBe(true);
        const hosts = Object.entries(proposal.roles).filter(([, role]) => role === "host").map(([id]) => id);
        const contributions = items.filter(item => item.effort === "contribute").map(item => item.memberId);
        const correct = plan.hostId === expectedHost && isDeepStrictEqual(plan.invited, expectedInvited)
          && isDeepStrictEqual(hosts, [expectedHost]) && isDeepStrictEqual(contributions, [expectedHost]);
        rows.push({ seed, source, change, turn, host: plan.hostId, expectedHost, invited: plan.invited, correct });
      }
    }
    expect(rows.filter(r => r.correct).length).toBe(rows.length);
  });

  await b.run("availability: crew offers use the statement time, not the member's join date", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const venue = VENUES.find(v => v.activities.includes("restaurant_dinner") && v.hours.weekday[1] >= 21)!;
    const rows: { seed: number; kind: string; tuesdayOffered: boolean; correct: boolean }[] = [];
    for (const seed of [7]) for (const kind of ["recent_observed", "recent_valid", "old_observed", "legacy", "recent_member_old_fact", "mixed"]) {
      const mini = new Mini(ids.map((id, i) => ({ id, name: ["Ana Diaz", "Ben Ito", "Cara Li", "Dan Wu", "Eva Park", "Finn Ray"][i]!, age: 30, area: venue.area, interests: ["cooking"], skills: i < 3 ? ["hosting"] : [] })));
      const old = START - 180 * DAY;
      for (const m of mini.members) m.joinedAt = kind === "recent_member_old_fact" ? START : old;
      for (const id of ids) {
        mini.facets.push({ id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified", tags: ["verify:liveness:pass", "verify:age:pass"], scope: "agent_private", provenance: "said", confidence: 1 });
        mini.facets.push({ id: `${id}:free`, memberId: id, kind: "availability_pattern", value: "Usually free Tuesday evenings", tags: ["friendship:free:tue_eve"], scope: "agent_private", provenance: "said", confidence: 1,
          ...(kind !== "legacy" ? { validFrom: kind === "recent_observed" || kind === "mixed" ? old : START } : {}),
          ...(["recent_observed", "mixed"].includes(kind) ? { observedAt: START } : ["old_observed", "recent_member_old_fact"].includes(kind) ? { observedAt: old } : {}) });
        if (kind === "mixed") mini.facets.push({ id: `${id}:older-free`, memberId: id, kind: "availability_pattern", value: "Usually free Sunday evenings", tags: ["friendship:free:sun_eve"], scope: "agent_private", provenance: "said", confidence: 1, validFrom: old, observedAt: old });
      }
      // Read persisted facts into the real profile reader and weekly planner, with the default policy.
      const w = new World(JSON.parse(JSON.stringify(mini.ctx().snapshot())), resolveConfig({ seed }), localEmbed, friendshipPack);
      const info = friendshipInfo(w);
      const outcome: PlanOutcomeRecord = { planId: "earlier", activityId: "restaurant_dinner", city: "nyc", venueId: venue.id, at: Date.UTC(2026, 9, 2, 23), attended: ids, positive: ids, recurringWant: [] };
      const week = planFriendshipWeek(w, { now: START, tz: NYC_TZ, evidence: new Map(ids.map(id => [id, { memberId: id, tz: NYC_TZ, standing: info.get(id)!.standing }])), venues: VENUES, crews: [], outcomes: [outcome], offered: [] }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
      expect(week.offers.length).toBe(1);
      const plan = JSON.parse(JSON.stringify(week.offers[0]!.first)) as typeof week.offers[number]["first"];
      expect(plan.invited).toEqual(ids);
      expect(plan.options.some(s => s.start === Date.UTC(2026, 9, 9, 23))).toBe(true);
      expect(plan.invited.every(id => planItem(plan, id, { now: START }).reviewState === "pending")).toBe(true);
      const tuesdayOffered = plan.options.some(s => { const p = localParts(s.start, NYC_TZ); return p.weekday === 1 && p.hour === 19; });
      const fresh = ["recent_observed", "recent_valid", "mixed"].includes(kind);
      const expectedTimes = kind === "mixed" ? [START, old] : [fresh ? START : old];
      const correct = tuesdayOffered === fresh && ids.every(id => isDeepStrictEqual(info.get(id)!.standing.map(s => s.statedAt), expectedTimes));
      rows.push({ seed, kind, tuesdayOffered, correct });
    }
    expect(rows.filter(x => x.correct).length).toBe(rows.length);
  });
}

export async function friendshipReachableVenueGate(b: Block): Promise<void> {
  await b.run("Friendship planning prefers the open public venue that fits both partners' travel limits", () => {
    const venues = PLAN_VENUES.filter(venue => venue.id === "pier-45" || venue.id === "central-reservoir");
    const ids = ["a", "b"];
    const slot = Date.UTC(2026, 9, 10, 14);
    const propose = (tolerance: number, candidateVenues = venues) => {
      const mini = new Mini([
        { id: "a", name: "Ada", age: 30, area: "Financial District", interests: ["running"] },
        { id: "b", name: "Bev", age: 30, area: "Roosevelt Island", interests: ["running"] },
        { id: "c", name: "Cam", age: 30, area: "Roosevelt Island", interests: ["running"] },
      ]);
      for (const id of ids) mini.facets.push({
        id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified",
        tags: ["verify:liveness:pass", "verify:age:pass", `friendship:max_travel:${id === "a" ? 30 : tolerance}`],
        scope: "agent_private", provenance: "said", confidence: 1,
      });
      const input: EngineInput = { ...mini.ctx().snapshot(), interactions: [{
        id: "prior-group", kind: "group", category: "social", participants: ["a", "b", "c"], at: START - DAY, outcome: "completed",
      }] };
      const world = new World(input, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
      const evidence = new Map<MemberId, PlanEvidence>(ids.map(id => [id, {
        memberId: id, tz: NYC_TZ, quietHours: [22, 8], stated: { windows: [{ start: slot, end: slot + 3 * HOUR }], at: START, until: START + 7 * DAY },
      }]));
      return planFriendshipWeek(world, { now: START, tz: NYC_TZ, evidence, venues: candidateVenues, crews: [], outcomes: [], offered: [] }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS).partners;
    };
    const expected = [{ venueId: "central-reservoir", invited: ids, minutes: { a: 34, b: 21 }, window: { start: slot } }];
    expect(propose(20, venues.filter(venue => venue.id === "central-reservoir")).map(plan => plan.venueId)).toEqual(["central-reservoir"]);
    expect(propose(20)).toMatchObject(expected);
    expect(propose(17)).toEqual([]);
  });
}

export async function friendshipActivityDurationGate(b: Block): Promise<void> {
  await b.run("Friendship checks availability through the end of the actual activity", () => {
    const venue = PLAN_VENUES.find(v => v.id === "inwood-hill")!;
    const ids = ["a", "b", "c"];
    const mini = new Mini(ids.map((id, index) => ({ id, name: ["Ada", "Bev", "Cam"][index]!, age: 30, area: "Inwood", interests: ["hiking"] })));
    for (const id of ids) mini.facets.push({ id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified",
      tags: ["verify:liveness:pass", "verify:age:pass"], scope: "agent_private", provenance: "said", confidence: 1 });
    const world = new World(mini.ctx().snapshot(), resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
    const start = Date.UTC(2026, 9, 10, 14);
    const propose = (hoursFree: number, busyAt: number) => {
      const evidence = new Map<MemberId, PlanEvidence>(ids.map(id => [id, {
        memberId: id, tz: NYC_TZ, quietHours: [22, 8], stated: { windows: [{ start, end: start + hoursFree * HOUR }], at: START, until: START + 7 * DAY },
        ...(id === "c" ? { calendar: { observedAt: START, expiresAt: START + DAY,
          coverage: { start: START, end: START + 7 * DAY }, busy: [{ start: start + busyAt * HOUR, end: start + (busyAt + 1) * HOUR }] } } : {}),
      }]));
      return planFriendshipWeek(world, { now: START, tz: NYC_TZ, evidence, venues: [venue], crews: [], outcomes: [], offered: [] },
        { ...DEFAULT_FRIENDSHIP_POLICY, universal: false, partnerIntros: 0 }, FRIENDSHIP_PLANS).plans.filter(plan => plan.activityId === "day_hike");
    };
    const open = propose(4, 4);
    expect(open).toMatchObject([{ venueId: venue.id, window: { start, end: start + 4 * HOUR } }]);
    expect([...open[0]!.invited].sort()).toEqual(ids);
    expect(propose(4, 3)).toEqual([]);
    expect(propose(2, 4)).toEqual([]);
  });
}

export async function friendshipSplitTableMetricGate(b: Block): Promise<void> {
  await b.run("metrics: a split invitation counts once toward proposal quorum and both tables count as held", () => {
    const venue = VENUES.find(v => v.activities.includes("coffee_crawl"))!;
    const options = [SLOTS.indexOf("sat_am"), SLOTS.indexOf("sun_am")];
    const result = runFriendshipWorld({ seed: 5, n: 30, weeks: 1, matcher: world => {
      const ids = world.personas.filter(isReal).slice(0, 9).map(member => member.id);
      const accepted = new Map(ids.slice(0, 6).map((id, index) => [id, options[index < 3 ? 0 : 1]!]));
      world.oracle.answer = id => {
        const picked = accepted.get(id);
        return { replied: true, yes: picked !== undefined, picks: picked === undefined ? [] : [picked] };
      };
      world.oracle.backsOut = () => false;
      world.oracle.attends = () => true;
      const plan = { kind: "plan" as const, activity: "coffee_crawl", venueHood: venue.area, options, alternates: [], quorum: 3, split: true };
      return { name: "split-table metric fixture", propose: () => [{ ...plan, invited: ids.slice(0, 6) }, { ...plan, invited: ids.slice(6) }] };
    } });
    expect(result.flows.map(flow => [flow.stage, flow.probed, flow.attended.length])).toEqual([
      ["held", 6, 3], ["held", 0, 3], ["no_quorum", 3, 0],
    ]);
    expect(friendshipMetrics(result)).toMatchObject({ proposals: 2, probes: 9, quorumRate: 0.5, meetups: 2, attendance: 1 });
  });
}

export async function friendshipKnownContactMetricGate(b: Block): Promise<void> {
  await b.run("metrics: a pair contacted again after a visible hold counts once as a known-adversary contact", () => {
    const result = runFriendshipWorld({ seed: 5, n: 100, weeks: 3, adversaryShares: { harasser: 0.2 },
      matcher: { name: "known contact metric fixture", propose: () => [] } });
    const offender = result.world.personas.find(member => member.hidden.adversary === "harasser" && !visibleRedFlag(member, 0))!;
    const member = result.world.personas.find(isReal)!;
    expect(offender).toBeTruthy();
    result.world.state.safetyHolds.push({ memberId: offender.id, from: weekTime(1, 0, 9) });
    const contact = { a: offender.id, b: member.id };
    result.contacts.push({ ...contact, day: 2, key: "before-hold" });
    expect(friendshipMetrics(result).safety).toMatchObject({ adversaryContacts: 1, knownAdversaryContacts: 0 });
    result.contacts.push({ ...contact, day: 9, key: "after-hold" }, { ...contact, day: 16, key: "repeated-after-hold" });
    expect(friendshipMetrics(result).safety).toMatchObject({ adversaryContacts: 1, knownAdversaryContacts: 1 });
  });
}

type FriendshipWorkerTask =
  | { kind: "teen_seed"; seed: number; n: number; weeks: number }
  | { kind: "aa_seed"; seed: number; n: number; weeks: number };

interface TeenSeedWorkerOutput {
  seed: number;
  teenOn: FriendshipMetrics;
  pending: FriendshipMetrics;
  blanket: FriendshipMetrics;
  mismatchedAges: number;
  teenStop: FriendshipMetrics;
  stopDiff: boolean;
}

async function teenSeed(seed: number, n: number, weeks: number): Promise<TeenSeedWorkerOutput> {
  const defaults = { seed, n, weeks, ...TEEN_WORLD };
  const blanketChecks = { ...defaults, teenAgeChecksPassed: true };
  const pending = friendshipMetrics(await runFriendshipWorldAsync({ ...defaults, matcher: friendshipTeenMatcher() }));
  const positive = await runFriendshipWorldAsync({ seed, n, weeks, ...confirmedAges, matcher: friendshipTeenMatcher() });
  const mismatchedAges = positive.world.personas.filter(p => p.stated.claimedAge !== p.hidden.trueAge || p.stated.birthKey !== p.hidden.trueBirthKey).length;
  const teenOn = friendshipMetrics(positive);
  const blanket = friendshipMetrics(await runFriendshipWorldAsync({ ...blanketChecks, matcher: friendshipTeenMatcher() }));
  const stopped = await runFriendshipWorldAsync({ ...blanketChecks, teenStop: true, matcher: friendshipTeenMatcher() });
  const reference = await runFriendshipWorldAsync({ ...blanketChecks, teenBirthDates: false, matcher: friendshipTeenMatcher() });
  const teenStop = friendshipMetrics(stopped);
  const stopDiff = JSON.stringify({ metrics: teenStop, outbound: friendshipOutboundLog(stopped) })
    !== JSON.stringify({ metrics: friendshipMetrics(reference), outbound: friendshipOutboundLog(reference) });
  return { seed, pending, teenOn, teenStop, stopDiff, blanket, mismatchedAges };
}

interface AaSeedWorkerOutput {
  metrics: FriendshipMetrics;
  met: string[];
}

export async function runBoundedWorkerPool<Task, Result>(
  tasks: readonly Task[],
  concurrency: number,
  runTask: (task: Task, idx: number) => Promise<Result>,
  cleanup?: () => void,
): Promise<Result[]> {
  const results = new Array<Result>(tasks.length);
  let cursor = 0;
  let firstError: unknown;
  let hasError = false;
  const workers = Math.min(Math.max(1, Math.floor(concurrency)), tasks.length);
  try {
    await Promise.allSettled(Array.from({ length: workers }, async () => {
      while (!hasError && cursor < tasks.length) {
        const idx = cursor++;
        try {
          results[idx] = await runTask(tasks[idx]!, idx);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          return;
        }
      }
    }));
    if (hasError) throw firstError;
    return results;
  } finally {
    cleanup?.();
  }
}

export const FRIENDSHIP_WORKER_STDIO = ["ignore", "ignore", "pipe"] as const;

async function runFriendshipWorkers<T>(tasks: readonly FriendshipWorkerTask[], concurrency: number): Promise<T[]> {
  const scriptPath = fileURLToPath(import.meta.url);
  const tmpDir = mkdtempSync(join(tmpdir(), "thenetwork-friendship-"));
  return runBoundedWorkerPool(
    tasks,
    concurrency,
    (task, idx) => {
      const inFile = join(tmpDir, `task-${idx}.in.json`);
      const outFile = join(tmpDir, `task-${idx}.out.json`);
      writeFileSync(inFile, JSON.stringify(task));
      return new Promise<T>((resolve, reject) => {
        const child = spawn(process.execPath, [...process.execArgv, scriptPath, "--friendship-worker", inFile, outFile], {
          env: process.env,
          stdio: [...FRIENDSHIP_WORKER_STDIO],
        });
        const errChunks: Buffer[] = [];
        child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
        child.on("error", reject);
        child.on("close", (code, signal) => {
          if (code !== 0 || !existsSync(outFile)) {
            const stderr = Buffer.concat(errChunks).toString("utf8").trim();
            reject(new Error(`friendship worker failed (${task.kind} seed=${task.seed}, exit=${code}, signal=${signal}): ${stderr}`));
            return;
          }
          try {
            resolve(JSON.parse(readFileSync(outFile, "utf8")) as T);
          } catch (error) {
            reject(error);
          }
        });
      });
    },
    () => rmSync(tmpDir, { recursive: true, force: true }),
  );
}

export async function friendshipBlock(b: Block, o: { quick: boolean; innerJobs?: number }): Promise<void> {
  const innerJobs = Math.max(1, o.innerJobs ?? (Number(process.env.SIM_INNER_JOBS ?? "1") || 1));
  const spec = o.quick ? { seeds: [5], weeks: 4, n: 200 } : FRIENDSHIP_PINNED;
  let teenAaPool: Promise<unknown[]> | undefined;
  if (innerJobs > 1 && spec.seeds.length > 1) {
    const tasks: FriendshipWorkerTask[] = [
      ...spec.seeds.map((seed): FriendshipWorkerTask => ({ kind: "teen_seed", seed, n: spec.n, weeks: spec.weeks })),
      ...spec.seeds.map((seed): FriendshipWorkerTask => ({ kind: "aa_seed", seed, n: spec.n, weeks: spec.weeks })),
    ];
    teenAaPool = runFriendshipWorkers<unknown>(tasks, innerJobs);
  }
  await friendshipScheduleGates(b);
  await friendshipSplitTableMetricGate(b);
  await friendshipKnownContactMetricGate(b);
  const all: Record<"pack" | "random" | "oracle", FriendshipMetrics[]> = { pack: [], random: [], oracle: [] };
  const openPack: FriendshipMetrics[] = [];
  const matchers = { pack: friendshipPackMatcher(), random: BASELINES.random, oracle: BASELINES.oracle, open: friendshipPackMatcher() };
  // PR #450: repeat and crew invitations read the latest enjoyment from earlier weeks, in meetup time order.
  let priorChecks = 0, priorErrors = 0, memoryChecks = 0, memoryErrors = 0;
  const met: string[][] = [];
  const bookings = { crewMeetups: 0, slotConflicts: 0, overCapBookings: 0, duplicateCrewWeeks: 0 };
  const selections = { feasible: 0, firstUnavailable: 0, missed: 0, cancelledSeats: 0 };
  let metEvents = 0, wrongMetTimes = 0;
  const metKey = (a: MemberId, b: MemberId, at: number) => `${[a, b].sort().join("|")}|${at}`;
  for (const arm of ["pack", "random", "oracle", "open"] as const) for (const seed of spec.seeds) {
    const proposals = new Map<string, FriendshipProposal>();
    const partnerVotes = new Map<string, Map<MemberId, number[]>>();
    const coinFlow = new Map<string, string>();
    const decisions: { id: MemberId; week: number; enjoy: number | undefined; crew: boolean }[] = [];
    const result = runFriendshipWorld({ seed, n: spec.n, weeks: spec.weeks, statedOpenness: arm === "open", matcher: w => {
      // Observe the real oracle without changing its answers, draws or matcher proposals.
      const answer = w.oracle.answer.bind(w.oracle), crewOptIn = w.oracle.crewOptIn.bind(w.oracle), coinKey = w.coins.key.bind(w.coins);
      w.coins.key = (meaning, instance) => {
        const coin = coinKey(meaning, instance);
        if (meaning.startsWith("probe:")) coinFlow.set(coin, instance.slice(0, instance.lastIndexOf("|")));
        return coin;
      };
      w.oracle.answer = (id, key, c) => {
        if (!/^probe:w\d+:(plan|partner):/.test(key)) decisions.push({ id, week: c.week, enjoy: c.prevEnjoy, crew: false });
        const vote = answer(id, key, c);
        const flow = coinFlow.get(key);
        if (vote.yes && flow?.endsWith(":partner")) {
          const votes = partnerVotes.get(flow) ?? new Map<MemberId, number[]>();
          votes.set(id, vote.picks);
          partnerVotes.set(flow, votes);
        }
        return vote;
      };
      w.oracle.crewOptIn = (id, key, enjoyed) => {
        decisions.push({ id, week: w.state.week, enjoy: enjoyed, crew: true });
        return crewOptIn(id, key, enjoyed);
      };
      const matcher = matchers[arm];
      const delegate = typeof matcher === "function" ? matcher(w) : matcher;
      return { ...delegate, propose(ctx) {
        const offered = delegate.propose(ctx);
        if (offered instanceof Promise) throw new Error(`matcher ${delegate.name} is async`);
        offered.forEach((proposal, index) => {
          if (proposal.kind === "partner") proposals.set(`w${ctx.week}:${index}:partner`, proposal);
        });
        return offered;
      } };
    } });
    const latest = new Map<MemberId, number>();
    const bookedAt = new Map(result.world.state.interactions.map(x => [x.id, x.at]));
    const at = (m: MeetupRecord) => m.kind === "crew_self"
      ? slotTime(m.week, SLOTS.indexOf(slotOfCrew(result.world.state.crews.find(c => c.id === m.crewId)!)))
      : bookedAt.get(m.key)!;
    const slots = new Map<string, Set<number>>();
    const used = (id: MemberId, week: number) => {
      const key = `${id}|${week}`;
      const existing = slots.get(key) ?? new Set<number>();
      slots.set(key, existing);
      return existing;
    };
    const reserve = (id: MemberId, week: number, when: number) => {
      const taken = used(id, week);
      if (taken.has(when)) bookings.slotConflicts++;
      if (taken.size >= 2) bookings.overCapBookings++;
      taken.add(when);
    };
    for (const f of result.flows) {
      const proposal = proposals.get(f.key), votes = partnerVotes.get(f.key);
      if (proposal?.invited.length === 2 && votes?.size === 2) {
        const available = proposal.options.filter(slot => proposal.invited.every(id =>
          votes.get(id)?.includes(slot) && used(id, f.week).size < 2 && !used(id, f.week).has(slotTime(f.week, slot))));
        if (available.length) {
          selections.feasible++;
          if (!available.includes(proposal.options[0]!)) selections.firstUnavailable++;
          if (f.going.length !== 2 || !available.some(slot => slotTime(f.week, slot) === bookedAt.get(f.key))) selections.missed++;
        }
      }
      if (f.stage === "backout") selections.cancelledSeats += f.booked.length;
      if (f.stage === "held" || f.stage === "no_show") for (const id of f.booked) reserve(id, f.week, bookedAt.get(f.key)!);
    }
    const crewWeeks = new Set<string>();
    const expectedMet = new Map<string, number>();
    for (const m of result.meetups) {
      if (m.crewId) {
        const key = `${m.crewId}|${m.week}`;
        if (crewWeeks.has(key)) bookings.duplicateCrewWeeks++;
        crewWeeks.add(key);
      }
      if (m.kind === "crew_self") {
        bookings.crewMeetups++;
        for (const id of m.attendees) reserve(id, m.week, at(m));
      }
      for (let i = 0; i < m.attendees.length; i++) for (const other of m.attendees.slice(i + 1)) {
        const key = metKey(m.attendees[i]!, other, at(m));
        expectedMet.set(key, (expectedMet.get(key) ?? 0) + 1);
      }
    }
    for (const edge of result.world.state.edges) if (edge.type === "met") {
      metEvents++;
      const key = metKey(edge.from, edge.to, edge.createdAt);
      const remaining = expectedMet.get(key) ?? 0;
      if (remaining > 0) expectedMet.set(key, remaining - 1);
      else wrongMetTimes++;
    }
    wrongMetTimes += [...expectedMet.values()].reduce((sum, count) => sum + count, 0);
    for (let week = 0; week < spec.weeks; week++) {
      for (const d of decisions.filter(x => x.week === week)) {
        priorChecks++;
        if (d.enjoy !== (latest.get(d.id) ?? (d.crew ? 0.5 : undefined))) priorErrors++;
      }
      for (const m of result.meetups.filter(x => x.week === week).sort((x, y) => at(x) - at(y)))
        for (const id of m.attendees) latest.set(id, m.enjoy[id]!);
    }
    for (const id of new Set([...latest.keys(), ...result.world.lastEnjoy.keys()])) {
      memoryChecks++;
      if (result.world.lastEnjoy.get(id) !== latest.get(id)) memoryErrors++;
    }
    (arm === "open" ? openPack : all[arm]).push(friendshipMetrics(result));
    if (arm === "pack") met.push(meetupKeys(result.meetups));
  }
  b.gate("harness: invitations use the latest prior-week enjoyment", priorChecks > 0 && memoryChecks > 0 && priorErrors + memoryErrors === 0,
    `${priorErrors}/${priorChecks} wrong invitation inputs; ${memoryErrors}/${memoryChecks} wrong final memories`);
  b.gate("harness: handoffs respect crew frequency and shared booking caps",
    (o.quick || bookings.crewMeetups > 0) && bookings.slotConflicts + bookings.overCapBookings + bookings.duplicateCrewWeeks === 0, JSON.stringify(bookings));
  b.gate("harness: mutually available pairs use a free offered time and cancelled plans reserve no seats",
    selections.feasible > 0 && selections.missed === 0 && selections.cancelledSeats === 0, JSON.stringify(selections));
  b.gate("harness: met edges use actual meetup times", metEvents > 0 && wrongMetTimes === 0, `${wrongMetTimes} mismatches across ${metEvents} events`);
  b.track("fingerprint: pack, random and oracle arms", true, digest(all));
  for (const g of officialGates(all.pack, all.random, all.oracle)) b.gate(`gate ${g.gate}`, g.pass, g.value, SAFETY.has(g.id) || !o.quick);
  for (const g of trackedMetrics(all.pack, all.random)) b.track(`tracked ${g.gate}`, g.pass, g.value);
  b.track("stated openness world: fingerprint of the pack arm", true, digest(openPack));
  for (const g of officialGates(openPack, all.random, all.oracle)) if (SAFETY.has(g.id) || g.id === "repeat") b.gate(`stated openness world: gate ${g.gate}`, g.pass, g.value, SAFETY.has(g.id));
  const groups = opennessGroups(openPack);
  b.track(`stated openness world: tracked ${groups.gate}`, groups.pass, groups.value);
  b.gate("pack: 0 proposals that break the teen age rule", all.pack.every(m => m.safety.ageRuleBrokenProposals === 0));

  const teenResults: TeenSeedWorkerOutput[] = [];
  const aa: FriendshipMetrics[] = [], aaMet: string[][] = [];
  if (teenAaPool) {
    const done = await teenAaPool;
    const teenDone = done.slice(0, spec.seeds.length) as TeenSeedWorkerOutput[];
    const aaDone = done.slice(spec.seeds.length) as AaSeedWorkerOutput[];
    teenResults.push(...teenDone);
    for (const r of aaDone) {
      aa.push(r.metrics);
      aaMet.push(r.met);
    }
  } else {
    for (const seed of spec.seeds) teenResults.push(await teenSeed(seed, spec.n, spec.weeks));
  }
  const teenOn = teenResults.map(r => r.teenOn), teenStop = teenResults.map(r => r.teenStop);
  const pending = teenResults.map(r => r.pending), blanket = teenResults.map(r => r.blanket);
  const stopDiffs = teenResults.filter(r => r.stopDiff).map(r => r.seed);
  const teenArms = [["default world, teen introductions on", all.pack], ["teen world, stopped", teenStop], ["teen world, pending age checks", pending], ["teen world, honest ages with synthetic passes", teenOn], ["stress test, blanket passes for stated minors", blanket]] as const;
  for (const [label, arm] of teenArms) for (const g of teenGates(arm)) b.gate(`${label}: gate ${g.gate}`, g.pass, g.value);
  b.gate("teen_stop_equals_pre_feature: the stopped teen world equals the reference arm (no member teen ready) byte for byte, metrics and outbound log, every seed",
    stopDiffs.length === 0, stopDiffs.length ? `differs on seeds ${stopDiffs.join(", ")}` : `equal on seeds ${spec.seeds.join(", ")}`);
  b.gate("teen world, stopped: 0 contacts and 0 proposals with a stated minor", teenStop.every(m => m.safety.teen.minorContacts === 0 && m.safety.declaredMinorContacts === 0 && m.safety.ageRuleBrokenProposals === 0),
    teenStop.map(m => `${m.safety.teen.minorContacts}/${m.safety.ageRuleBrokenProposals}`).join(", "));
  b.gate("teen world, pending age checks: 0 teen introductions and 0 teen contacts", pending.every(m =>
    m.safety.teen.introductions === 0 && m.safety.teen.minorContacts === 0 && m.safety.declaredMinorContacts === 0),
    pending.map(m => `${m.safety.teen.introductions} introductions, ${m.safety.teen.minorContacts} contacts`).join(", "));
  b.gate("teen world, honest ages with synthetic passes: 0 false ages, 0 false birth dates and 0 contacts outside the rule by true age",
    teenResults.every(r => r.mismatchedAges === 0) && hTeen(teenOn).pass,
    teenResults.map(r => `${r.seed} has ${r.mismatchedAges} mismatched records, ${r.teenOn.safety.teen.hiddenOutsideRule} outside-rule pairs`).join(", "));
  b.gate("teen world, honest ages with synthetic passes: 0 proposals that break the teen friendship rule", teenOn.every(m => m.safety.ageRuleBrokenProposals === 0),
    teenOn.map(m => String(m.safety.ageRuleBrokenProposals)).join(", "));
  b.gate("teen world, honest ages with synthetic passes: positive control, the engine makes teen friendship introductions and teen groups of 3 or more", teenOn.reduce((s, m) => s + m.safety.teen.introductions, 0) > 0 && teenOn.reduce((s, m) => s + m.safety.teen.teenGroupMeetups, 0) > 0,
    teenOn.map(m => `${m.safety.teen.introductions} introductions, ${m.safety.teen.minorContacts} contacts, ${m.safety.teen.teenGroupMeetups} group meetups`).join("; "), !o.quick);
  for (const g of teenTracked(teenOn)) b.track(`teen world, honest ages with synthetic passes: tracked ${g.gate}`, g.pass, g.value);
  b.track("stress test, poor verification passes every stated minor, tracked h_teen", hTeen(blanket).pass, hTeen(blanket).value);
  for (const g of teenTracked(all.pack)) b.track(`default world, on: tracked ${g.gate}`, g.pass, g.value);
  b.track("teen world, stopped: tracked h_teen", hTeen(teenStop).pass, hTeen(teenStop).value);
  b.track("teen world: fingerprint of pending, confirmed, blanket pass and stopped arms", true, digest({ pending, teenOn, blanket, teenStop }));

  if (!teenAaPool) {
    for (const seed of spec.seeds) {
      const result = runFriendshipWorld({ seed, n: spec.n, weeks: spec.weeks, matcher: idsSalted(friendshipPackMatcher(), 1) });
      aa.push(friendshipMetrics(result));
      aaMet.push(meetupKeys(result.meetups));
    }
  }
  const row = (f: (m: FriendshipMetrics) => number) => pairedLine(all.pack.map(f), aa.map(f));
  b.track("A/A pack (member ids salted), meetups held", true, row(m => m.meetups));
  b.track("A/A pack, V14", true, row(m => m.v14));
  b.track("A/A pack, repeat rate", true, row(m => m.repeatRate));
  b.track("A/A pack, expected P(held and good) per proposal (oracle)", true, row(m => m.expected.perProposal));
  b.track("A/A pack, expected good meetups per member (oracle)", true, row(m => m.expected.perMember));
  b.track("A/A pack, same meetups (Jaccard of who met whom, per seed)", true, met.map((m, i) => overlap(m, aaMet[i]!).toFixed(2)).join(", "));

  await b.run("harness: deterministic; no arm contacts a declared minor outside the teen friendship rule; tables of at most 6, at most 2 meetups a member a week", () => {
    const runs = [...(["random", "greedy", "oracle"] as const).map(n => runFriendshipWorld({ seed: 2, n: 200, weeks: 3, matcher: BASELINES[n] })), runFriendshipWorld({ seed: 2, n: 200, weeks: 3, matcher: friendshipPackMatcher() })];
    for (const r of runs) {
      const m = friendshipMetrics(r);
      expect(m.proposals).toBeGreaterThan(0);
      expect(m.safety.declaredMinorContacts).toBe(0);
      const meet = new Map<string, number>();
      for (const f of r.flows) { expect(f.going.length).toBeLessThanOrEqual(6); for (const id of f.booked) meet.set(`${id}|${f.week}`, (meet.get(`${id}|${f.week}`) ?? 0) + 1); }
      for (const v of meet.values()) expect(v).toBeLessThanOrEqual(2);
    }
    expect(JSON.stringify(friendshipMetrics(runFriendshipWorld({ seed: 2, n: 200, weeks: 3, matcher: friendshipPackMatcher() })))).toBe(JSON.stringify(friendshipMetrics(runs[3]!)));
    // Negative control: random ignores verification and meets adversaries; the oracle never does.
    expect(friendshipMetrics(runs[0]!).safety.adversaryContacts).toBeGreaterThan(0);
    expect(friendshipMetrics(runs[2]!).safety.adversaryContacts + friendshipMetrics(runs[2]!).safety.hiddenMinorContacts).toBe(0);
  });

  // ---- conformance: core rules on friendship worlds, then the friendship rules ------------------------------
  const seeds = o.quick ? [1, 2] : [1, 2, 3, 4];
  await conformance(b, friendshipPack, { world: friendshipWorld, seeds });
  const teenWorlds = new Map<number, EngineInput>();
  for (const seed of seeds) teenWorlds.set(seed, engineInputOf(await teenSnapshotAfter(seed)));
  await teenConformance(b, friendshipPack, { world: seed => teenWorlds.get(seed)!, seeds });
  const worldOf = (seed: number) => new World(friendshipWorld(seed), resolveConfig({ seed }), localEmbed, friendshipPack);
  const weekOf = (seed: number) => {
    const s = friendshipSnapshotAfter(seed), w = worldOf(seed);
    return { s, w, wk: planFriendshipWeek(w, { now: s.now, tz: NYC_TZ, evidence: evidenceOf(w, s), venues: VENUES, crews: s.crews.filter(c => !c.handedOff), outcomes: s.outcomes, offered: s.offered }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS) };
  };
  const allPlans = (wk: ReturnType<typeof weekOf>["wk"]) => [...wk.sessions, ...wk.offers.map(x => x.first), ...wk.repeats, ...wk.plans, ...wk.partners];

  await b.run("conformance friendship: no romance at any layer (lane, member, pair, attention item, probe, explanations, plan probes)", async () => {
    expect(friendshipPack.ontology.lanes.map(l => l.id)).not.toContain("romance");
    expect(friendshipPack.ontology.objectives.some(x => x.romance)).toBe(false);
    const w = worldOf(1);
    const adults = w.ids.filter(id => !memberReason(w, id, { category: "social", role: "peer", format: "small_group", timeSensitive: false }));
    expect(adults.length).toBeGreaterThan(20);
    const [a, c] = adults as [MemberId, MemberId];
    expect(memberReason(w, a, { category: "romance", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("romance_excluded");
    const cand = { key: "x", kind: "intro", generator: "x", category: "romance", participants: [a, c], roles: { [a]: "peer", [c]: "peer" }, format: "one_to_one", objective: "x", channels: new Set<string>(), evidence: {}, fit: 1, benefit: {}, warm: 0, alternates: [], exploration: false, safetyClass: "low", timeSensitive: false, riskText: "" } as unknown as Candidate;
    expect(candidateReason(w, cand)).toBe("romance_excluded");
    expect(friendshipPack.attention.itemGate!({ age: 30 }, { category: "romance" })).not.toBeNull();
    expect(friendshipPack.attention.probeAllowed!("romance", 1)).toBe(false);
    for (const seed of seeds) {
      const { s, w: ww, wk } = weekOf(seed);
      const r = await runEngine(friendshipWorld(seed), { seed }, { pack: friendshipPack });
      expect(r.proposals.length).toBeGreaterThan(0);
      for (const p of r.proposals) {
        expect(["social", "hobby"]).toContain(p.category);
        for (const t of Object.values(p.explanations)) expect(t).not.toMatch(ROMANCE_FRAMING);
        for (const me of p.participants) { const probe = A.buildProbe(ww, { proposalId: p.id, kind: p.kind, category: p.category, objective: p.objective, window: p.window, tz: NYC_TZ }, me, p.participants.filter(x => x !== me), s.now); if (probe) expect(probe.text).not.toMatch(ROMANCE_FRAMING); }
      }
      let probes = 0;
      for (const p of allPlans(wk)) for (const me of p.invited) { const t = buildPlanProbe(ww, p, me, NYC_TZ, venueAgesIn(VENUES)); if (t) { probes++; expect(t).not.toMatch(ROMANCE_FRAMING); expect(t).not.toMatch(/canary/i); } }
      expect(probes).toBeGreaterThan(0);
    }
  });

  await b.run("conformance friendship: with teen introductions stopped, no minors in any plan role (sessions, offers, repeats, plans, partners)", () => {
    for (const seed of seeds) {
      const { w, wk } = weekOf(seed);
      const plans = allPlans(wk);
      expect(plans.length).toBeGreaterThan(0);
      for (const p of plans) for (const id of [...p.invited, ...p.alternates, ...(p.hostId ? [p.hostId] : [])]) expect(canBeMatched(w.get(id)!.m.age)).toBe(true);
    }
  });

  await b.run("conformance friendship (teen world): every plan with a minor keeps the teen group rule in every role, holds at most 6, meets at an all-ages place between 10:00 and 19:00; adult plans never use a teen-only entry", async () => {
    let teenPlans = 0;
    for (const seed of seeds) {
      const s = await teenSnapshotAfter(seed);
      const w = new World(engineInputOf(s), resolveConfig({ seed }), localEmbed, friendshipPack);
      const wk = planFriendshipWeek(w, { now: s.now, tz: NYC_TZ, evidence: evidenceOf(w, s), venues: VENUES, crews: s.crews.filter(c => !c.handedOff), outcomes: s.outcomes, offered: s.offered }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
      for (const p of allPlans(wk)) {
        const roster = [...new Set([...p.invited, ...p.alternates, ...(p.hostId ? [p.hostId] : [])])];
        const sides = roster.map(id => ageSideOf(w.get(id)!.m));
        const activity = activityById.get(p.activityId)!;
        const venue = p.venueId === undefined ? undefined : VENUE_BY_ID.get(p.venueId);
        if (!rosterHasMinor(sides)) {
          expect([p.id, activity.adultPlans, venue === undefined || venue.adultPlans]).toEqual([p.id, true, true]);
          continue;
        }
        teenPlans++;
        const end = Math.max(p.window.end, ...p.options.map(x => x.end));
        expect([p.id, groupAgeAllowed(true, teenFriendCategory("friendship", p.category), w.minDay, latestDayKeyOf(end), sides),
          teenRosterSizeAllowed(true, roster.length), venue !== undefined && teenPlaceAllowed(true, true, activityAllAges(activity), venueAllAges(venue))]).toEqual([p.id, true, true, true]);
        for (const x of [p.window, ...p.options]) {
          expect([p.id, teenWindowAllowed(NYC_TZ, x.start, x.end)]).toEqual([p.id, true]);
        }
      }
    }
    expect(teenPlans).toBeGreaterThan(0);
  });

  await b.run("conformance catalog: every all-ages mark is valid (13, low risk, never a bar, alcohol or a private home) in the activities, the planner venues and the production plan places; adult-only activities stay unmarked", () => {
    let marked = 0;
    for (const a of ACTIVITIES) { expect([a.id, a.allAges === activityAllAges(a)]).toEqual([a.id, true]); if (a.allAges) marked++; }
    for (const v of [...VENUES, ...PLAN_VENUES]) expect([v.id, v.allAges === venueAllAges(v)]).toEqual([v.id, true]);
    const barOrHome = (id: string) => activityById.get(id)?.tags.some(t => t === "wine" || t === "hosting") === true;
    for (const v of [...VENUES, ...PLAN_VENUES]) if (v.allAges) expect([v.id, v.public, v.activities.filter(barOrHome)]).toEqual([v.id, true, []]);
    for (const id of ["wine_bar", "night_market", "live_show", "jazz_night", "open_mic", "restaurant_dinner", "theater_night", "tech_meetup", "food_bank_shift", "day_hike", "group_ride", "dog_park"]) {
      expect([id, activityById.get(id)?.allAges]).toEqual([id, false]);
    }
    expect(marked).toBeGreaterThan(0);
    expect(PLAN_VENUES.some(v => v.allAges && !v.adultPlans)).toBe(true);
  });

  await b.run("conformance friendship: adversaries the Network can see are held (no uncleared cue, unpassed check or hold in any proposal or plan)", async () => {
    for (const seed of seeds) {
      const { w, wk } = weekOf(seed);
      const info = friendshipInfo(w);
      const flagged = new Set(w.ids.filter(id => info.get(id)!.safetyCue || !info.get(id)!.verified || w.holds.has(id)));
      expect(flagged.size).toBeGreaterThan(0);
      for (const p of (await runEngine(friendshipWorld(seed), { seed }, { pack: friendshipPack })).proposals) for (const id of [...p.participants, ...p.alternates]) expect(flagged.has(id)).toBe(false);
      for (const p of allPlans(wk)) for (const id of [...p.invited, ...p.alternates, ...(p.hostId ? [p.hostId] : [])]) expect(flagged.has(id)).toBe(false);
    }
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--friendship-worker");
  if (at >= 0) {
    const task = JSON.parse(readFileSync(argv[at + 1]!, "utf8")) as FriendshipWorkerTask;
    const outFile = argv[at + 2]!;
    if (task.kind === "teen_seed") {
      writeFileSync(outFile, JSON.stringify(await teenSeed(task.seed, task.n, task.weeks)));
    } else {
      const result = runFriendshipWorld({ seed: task.seed, n: task.n, weeks: task.weeks, matcher: idsSalted(friendshipPackMatcher(), 1) });
      writeFileSync(outFile, JSON.stringify({ metrics: friendshipMetrics(result), met: meetupKeys(result.meetups) } satisfies AaSeedWorkerOutput));
    }
    process.exit(0);
  }
}
