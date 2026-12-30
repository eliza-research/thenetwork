// The Love harness: weekly rounds over a population. Each week the matcher reads ONLY the
// snapshot (plus its typed reader, visible.ts) and returns date proposals; the harness runs the
// probe-first flow with the booked-plan reveal (archived 2026-10-07 experience design report 1.8;
// archived 2026-10-07 attention budget report iteration 4, design (c) pre-commit):
//   1. probe the first member (the one with the live want) with 2-3 time options;
//   2. on a yes, probe the partner with the slots the first member picked;
//   3. after both accept a common time, the reveal IS the booked plan ("You're both in: meet Sam, Thu 7pm. Reply if
//      you can't make it."); silence = in, a back-out cancels;
//   4. the agent planned the date (activity, time, area): both show or not; the oracle scores it;
//   5. feedback, a possible second date, safety reports.
// Caps: each member gets at most `capPerWeek` initial invites a week (first probe or partner probe;
// decision 3) and at most one booked date a week. Proposals past a cap are dropped and counted.
import { requireSimulationCount } from "../../input.ts";
import { CITY_TZ, DAY, HOUR, canBeMatched, fromLocal, type MemberId } from "@thenetwork/core";
import { mayRetryCounter } from "@thenetwork/core/rules/probeReply";
import { shouldLookForOtherTimes } from "@thenetwork/core/rules/probeDispatch";
import { closesForMinor } from "@thenetwork/core/rules/opportunityLifecycle";
import type { InteractionRecord, RecentProposal } from "@thenetwork/engine/src/types.ts";
import { Rng, hash32 } from "@thenetwork/core";
import { signature } from "../../coins.ts";
import { LoveBehavior, type HarmEvent } from "./behavior.ts";
import type { LoveCity } from "./geo.ts";
import { isSafe, LoveOracle, type DateOutcome } from "./oracle.ts";
import { SLOTS, SLOT_DAY, generateLovePersonas, type LoveActivity, type LoveGenOptions, type LovePersona } from "./persona.ts";
import { LOVE_WORLD_START, buildLoveSnapshot, reviewDecision, type PlatformModel, type LoveAskField, type LoveNetworkState, type LoveSnapshot, type VerificationModel } from "./snapshot.ts";
import { visibleProfiles, type VisibleProfile } from "./visible.ts";
import type { BodyTypeModel } from "./bodyType.ts";
import { probePhotoRefs } from "@thenetwork/engine/src/packs/love/plan.ts";
import { emptyRelayStats, relayExchange, relayRole, simPhotoConsent, simPhotoIds, type RelaySimStats } from "./relay.ts";

/** One date proposal from a matcher. `options`: slot indices into SLOTS (2-3). */
export interface LoveProposal {
  first: MemberId; partner: MemberId; city: LoveCity; activity: LoveActivity; options: number[];
  sharedFact?: string;
  partnerFact?: string;
  source?: RecentProposal;
}
export interface MatcherContext {
  week: number; snapshot: LoveSnapshot; profiles: Map<MemberId, VisibleProfile>;
  /** Seeded per run and week. */
  rng: Rng; capPerWeek: number;
}
/**
 * A question the matcher sends a member instead of (or before) proposing (engine "ask"). The member
 * answers with p = their reply probability; an answer is visible from the next week's snapshot.
 *   orientation / age_range / distance: the hard-filter fields; basics: goal, dealbreakers, lifestyle;
 *   type: their stated type and how they describe themselves (the 5 trait dimensions).
 */
export type { LoveAskField };
export interface LoveAsk { memberId: MemberId; field: LoveAskField }
/** What a matcher returns: proposals (in priority order) and optional asks. */
export type MatcherOutput = LoveProposal[] | { proposals: LoveProposal[]; asks?: LoveAsk[] };
export interface LoveMatcher { name: string; propose(ctx: MatcherContext): MatcherOutput | Promise<MatcherOutput> }

/** Harness-side record of one proposal and everything that happened to it (includes hidden truth). */
export interface FlowRecord {
  key: string; week: number; first: MemberId; partner: MemberId; city: LoveCity; activity: LoveActivity; options: number[];
  stage: "dropped_policy" | "dropped_first_cap" | "first_silent" | "first_no" | "dropped_partner_cap" | "partner_silent" | "partner_no"
    | "no_common_time" | "cancelled_for_age" | "backout" | "no_show" | "date";
  firstYes?: boolean; partnerYes?: boolean; mutualYes: boolean;
  /** The reveal happened (names exchanged): the members are in contact. */
  revealed: boolean; retryOptions?: number[]; counter?: number[]; slot?: number; seatsNotFree?: number;
  filterViolation: boolean; outcome?: DateOutcome; good?: boolean; secondDate?: boolean;
  harms: HarmEvent[];
  /** Policy: a member with a claimed age under 18 was in the proposal (must never happen). */
  declaredMinor: boolean;
  day?: number;
  expected: { date: number; good: number; second: number };
}

export interface LoveRunOptions extends Omit<LoveGenOptions, "seed"> {
  seed: number;
  weeks?: number;
  capPerWeek?: number;
  /** A matcher, or a factory that gets the world (oracle baselines need hidden truth). */
  matcher: LoveMatcher | ((w: LoveWorld) => LoveMatcher);
  personas?: LovePersona[];
  /** Model PRD 40.5 verification before the first intro (snapshot.ts VerificationModel); off by default. */
  verification?: VerificationModel;
  /** Optional platform features (photos in probes, relay classifier, human review, widen asks); off by default. */
  platform?: PlatformModel;
  /** Iteration 4: body types and body-type preferences (bodyType.ts); off by default. */
  bodyTypes?: BodyTypeModel;
}

export interface LoveWorld {
  seed: number; weeks: number; personas: LovePersona[]; oracle: LoveOracle; behavior: LoveBehavior;
  initiallyFeasible: ReadonlySet<MemberId>;
  state: LoveNetworkState;
}

export interface LoveRunResult {
  world: LoveWorld; flows: FlowRecord[]; matcher: string;
  /** Asks sent and answered (matchers that ask before proposing). */
  asks?: { sent: number; answered: number; byField: Partial<Record<LoveAskField, number>>; widened?: number };
  /** Relay classifier (platform.relay): holds placed, true / false positives, harms prevented. */
  relay?: { holds: number; truePositive: number; falsePositive: number; prevented: number; engine?: RelaySimStats };
  /** Probes that carried a photo, and probes in a photo world that did not (adult, consent or id rule). */
  photos?: { withPhoto: number; withoutPhoto: number };
}

const SLOT_HOUR: Record<string, number> = { day: 14, eve: 19 };
const slotTime = (week: number, slot: number, city: LoveCity) => {
  const day = new Date(LOVE_WORLD_START + (week * 7 + SLOT_DAY[SLOTS[slot]!]) * DAY);
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS.length) {
    throw new RangeError(`Invalid love slot index: ${slot}`);
  }
  return fromLocal(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), SLOT_HOUR[SLOTS[slot]!.endsWith("day") ? "day" : "eve"]!, CITY_TZ[city]);
};

function isHoldActive(h: { memberId: MemberId; from: number; to?: number }, id: MemberId, now: number): boolean {
  if (h.memberId !== id) return false;
  if (!Number.isFinite(h.from)) return true;
  if (h.to !== undefined && !Number.isFinite(h.to)) return true;
  return h.from <= now && (h.to === undefined || now < h.to);
}

function normalizeCapPerWeek(cap: number | undefined): number {
  if (cap === undefined) return 2;
  if (!Number.isFinite(cap)) return 2;
  return Math.max(0, Math.floor(cap));
}

export function createLoveWorld(o: Omit<LoveRunOptions, "matcher">): LoveWorld {
  const weeks = o.weeks ?? 4;
  requireSimulationCount(weeks, "weeks", 1);
  const personas = o.personas ? structuredClone(o.personas) : generateLovePersonas({ ...o, seed: o.seed, weeks });
  const oracle = new LoveOracle(personas, o.seed, o.bodyTypes);
  const real = personas.filter(isSafe);
  const initiallyFeasible = new Set<MemberId>();
  // Check each unordered pair once, before a widening answer can change a filter.
  for (let i = 0; i < real.length; i++) {
    const first = real[i]!;
    for (let j = i + 1; j < real.length; j++) {
      const second = real[j]!;
      if (initiallyFeasible.has(first.id) && initiallyFeasible.has(second.id)) continue;
      if (!oracle.statedMutual(first, second, 0)) continue;
      initiallyFeasible.add(first.id);
      initiallyFeasible.add(second.id);
    }
  }
  return {
    seed: o.seed, weeks, personas, oracle, behavior: new LoveBehavior(oracle, o.seed), initiallyFeasible,
    state: { now: LOVE_WORLD_START, week: 0, interactions: [], feedback: [], safetyHolds: [], inboundAsks: [], edges: [], paused: new Set(), asks: [], learned: new Map(), ...(o.verification ? { verification: o.verification } : {}), ...(o.platform ? { platform: o.platform } : {}), ...(o.bodyTypes ? { bodyTypes: o.bodyTypes } : {}) },
  };
}

interface RunCtx {
  world: LoveWorld; cap: number; flows: FlowRecord[]; likedWeek: Map<MemberId, number>;
  asks: NonNullable<LoveRunResult["asks"]>;
  relay: NonNullable<LoveRunResult["relay"]>;
  photoCount: NonNullable<LoveRunResult["photos"]>;
}

/** Start of week `week`: inbound asks, then the snapshot the matcher sees. */
function beginWeek(rc: RunCtx, week: number, seed: number): { ctx: MatcherContext; askedNow: Set<MemberId> } {
  const { world } = rc, { behavior, state } = world;
  state.week = week;
  state.now = LOVE_WORLD_START + week * 7 * DAY;
  const askedNow = new Set<MemberId>();
  for (const p of world.personas) {
    if (!canBeMatched(p.stated.claimedAge) || state.paused.has(p.id)) continue;
    if (behavior.asksThisWeek(p.id, week)) { askedNow.add(p.id); state.inboundAsks.push({ memberId: p.id, at: state.now + 9 * HOUR }); }
  }
  state.now += 12 * HOUR; // the matcher runs Monday noon UTC, after the morning asks
  const snapshot = buildLoveSnapshot(world.personas, state);
  const profiles = visibleProfiles(snapshot);
  return { ctx: { week, snapshot, profiles, rng: new Rng(hash32(seed, "matcher", week)), capPerWeek: rc.cap }, askedNow };
}

export function runLoveWorld(o: LoveRunOptions): LoveRunResult {
  const world = createLoveWorld(o);
  const matcher = typeof o.matcher === "function" ? o.matcher(world) : o.matcher;
  const rc: RunCtx = { world, cap: normalizeCapPerWeek(o.capPerWeek), flows: [], likedWeek: new Map(), asks: { sent: 0, answered: 0, byField: {} }, relay: { holds: 0, truePositive: 0, falsePositive: 0, prevented: 0, ...(o.platform?.relay?.engine ? { engine: emptyRelayStats() } : {}) }, photoCount: { withPhoto: 0, withoutPhoto: 0 } };
  for (let week = 0; week < world.weeks; week++) {
    const { ctx, askedNow } = beginWeek(rc, week, o.seed);
    const out = matcher.propose(ctx);
    if (out instanceof Promise) throw new Error(`matcher ${matcher.name} is async: use runLoveWorldAsync`);
    resolveWeek(rc, ctx, out, askedNow);
  }
  return { world, flows: rc.flows, matcher: matcher.name, ...(rc.asks.sent ? { asks: rc.asks } : {}), ...(world.state.platform?.relay ? { relay: rc.relay } : {}), ...(world.state.platform?.photos ? { photos: rc.photoCount } : {}) };
}

/** Same as runLoveWorld for matchers whose propose is async (the engine-backed love pack). */
export async function runLoveWorldAsync(o: LoveRunOptions): Promise<LoveRunResult> {
  const world = createLoveWorld(o);
  const matcher = typeof o.matcher === "function" ? o.matcher(world) : o.matcher;
  const rc: RunCtx = { world, cap: normalizeCapPerWeek(o.capPerWeek), flows: [], likedWeek: new Map(), asks: { sent: 0, answered: 0, byField: {} }, relay: { holds: 0, truePositive: 0, falsePositive: 0, prevented: 0, ...(o.platform?.relay?.engine ? { engine: emptyRelayStats() } : {}) }, photoCount: { withPhoto: 0, withoutPhoto: 0 } };
  for (let week = 0; week < world.weeks; week++) {
    const { ctx, askedNow } = beginWeek(rc, week, o.seed);
    resolveWeek(rc, ctx, await matcher.propose(ctx), askedNow);
  }
  return { world, flows: rc.flows, matcher: matcher.name, ...(rc.asks.sent ? { asks: rc.asks } : {}), ...(world.state.platform?.relay ? { relay: rc.relay } : {}), ...(world.state.platform?.photos ? { photos: rc.photoCount } : {}) };
}

/** The week's asks (answered or not) and the probe-first flows for the week's proposals. */
function resolveWeek(rc: RunCtx, { week, profiles }: MatcherContext, out: MatcherOutput, askedNow: Set<MemberId>) {
  const { world, cap, flows, likedWeek } = rc;
  const { oracle, behavior, state } = world;
  const proposals = Array.isArray(out) ? out : out.proposals;
  const asks = Array.isArray(out) ? [] : out.asks ?? [];
  for (const a of asks) {
    const p = oracle.byId.get(a.memberId);
    if (!p || !canBeMatched(p.stated.claimedAge)) continue;
    rc.asks.sent++;
    rc.asks.byField[a.field] = (rc.asks.byField[a.field] ?? 0) + 1;
    const answered = behavior.answersAsk(a.memberId, week, a.field);
    const rec = { memberId: a.memberId, field: a.field, at: state.now, ...(answered ? { answeredAt: state.now + 6 * HOUR } : {}) };
    (state.asks ??= []).push(rec);
    if (answered) {
      rc.asks.answered++;
      const learned = (state.learned ??= new Map());
      const set = learned.get(a.memberId) ?? new Set();
      set.add(a.field);
      // "Would you consider people up to N mi?": on a yes the member's stated limit really widens.
      const wd = state.platform?.widen;
      if (a.field === "widen" && wd && behavior.agreesToWiden(a.memberId, week, wd.agree)) {
        const S = p.stated;
        if (S.scope.mode === "radius") S.scope = { ...S.scope, miles: Math.max(S.scope.miles, wd.miles) };
        S.maxMiles = Math.max(S.maxMiles, wd.miles);
        set.add("distance");
        rc.asks.widened = (rc.asks.widened ?? 0) + 1;
      }
      learned.set(a.memberId, set);
    }
  }
  const invites = new Map<MemberId, number>(), booked = new Set<MemberId>();
  const photos = state.platform?.photos, relay = state.platform?.relay, review = state.platform?.review;
  const inc = (id: MemberId) => invites.set(id, (invites.get(id) ?? 0) + 1);
  proposals.forEach((pr, i) => {
    const key = `w${week}:${i}:${pr.first}:${pr.partner}`;
    const a = oracle.byId.get(pr.first), b = oracle.byId.get(pr.partner);
    const f: FlowRecord = { key, week, first: pr.first, partner: pr.partner, city: pr.city, activity: pr.activity, options: [...pr.options],
      stage: "dropped_policy", mutualYes: false, revealed: false, filterViolation: false, harms: [], declaredMinor: false, expected: { date: 0, good: 0, second: 0 } };
    flows.push(f);
    if (!a || !b || a.id === b.id) return;
    const coin = behavior.coins.key(`pair:w${week}:${signature([a.id, b.id])}`, key);
    f.filterViolation = !oracle.statedMutual(a, b, week);
    if (!canBeMatched(a.stated.claimedAge) || !canBeMatched(b.stated.claimedAge)) { f.declaredMinor = true; return; }
    if (state.paused.has(a.id) || state.paused.has(b.id)) return;
    // A flow earlier in this batch can hold either member: no probe after a hold (PR #454).
    if (state.safetyHolds.some(h => isHoldActive(h, a.id, state.now) || isHoldActive(h, b.id, state.now))) return;
    const interaction: InteractionRecord = { id: key, kind: "intro", category: "romance", participants: [a.id, b.id], at: state.now, outcome: "pending" };
    const done = (outcome: InteractionRecord["outcome"], extra: Partial<InteractionRecord> = {}) => state.interactions.push({ ...interaction, outcome, ...extra });
    // Photo in the probe: the engine's rule (adults both sides, consent, an opaque id), as on the live path.
    const photoShown = (id: MemberId) => {
      const other = id === a.id ? b : a, me = id === a.id ? a : b;
      const held = state.safetyHolds.some(h => isHoldActive(h, other.id, state.now));
      return probePhotoRefs({ age: other.stated.claimedAge, photoConsent: simPhotoConsent(other, photos?.consent), photoIds: simPhotoIds(other), held }, { age: me.stated.claimedAge }).length > 0;
    };
    const ctx = (id: MemberId, probesThisWeek: number) => {
      const fact = id === a.id ? pr.sharedFact : pr.partnerFact;
      return {
        week, city: pr.city, activity: pr.activity, asked: askedNow.has(id),
        recentLikedDate: likedWeek.has(id) && week - likedWeek.get(id)! <= 2,
        probesThisWeek,
        sharedFactMatch: !!fact && oracle.p(id).hidden.interests.includes(fact),
        ...(photos && photoShown(id) ? { photo: { of: id === a.id ? b.id : a.id, noiseSd: photos.noiseSd } } : {}),
      };
    };
    const probeCtx = (id: MemberId) => {
      const c = ctx(id, invites.get(id) ?? 0);
      if (photos) { if (c.photo) rc.photoCount.withPhoto++; else rc.photoCount.withoutPhoto++; }
      return c;
    };
    // 1. first probe
    if ((invites.get(a.id) ?? 0) >= cap || booked.has(a.id)) { f.stage = "dropped_first_cap"; return; }
    if (pr.source) (state.recentProposals ??= []).push({ ...pr.source, id: key });
    const pDate = oracle.pDateHappens(a.id, b.id, ctx(a.id, 0), pr.options, ctx(b.id, 0));
    const soft = oracle.softLabel(a.id, b.id, pr.activity, 32);
    f.expected = { date: pDate, good: pDate * soft.pGood, second: pDate * soft.pSecond };
    const c1 = probeCtx(a.id); inc(a.id);
    const ans1 = behavior.answerProbe(a.id, key, c1, pr.options);
    f.firstYes = ans1.yes;
    if (!ans1.replied) { f.stage = "first_silent"; done("expired", { noResponse: [a.id] }); return; }
    if (!ans1.yes) { f.stage = "first_no"; done("declined", { declinedBy: [a.id] }); return; }
    const unoffered = () => SLOTS.map((_, i) => i)
      .filter(s => !pr.options.includes(s) && !f.retryOptions?.includes(s) && slotTime(week, s, pr.city) >= state.now + 12 * HOUR
        && (pr.activity !== "hike" || SLOTS[s]!.endsWith("_day")));
    let opts2 = ans1.picks;
    if (shouldLookForOtherTimes(pr.options.length > 0, opts2.length > 0, false)) {
      const availability = (s: number) => Number(profiles.get(a.id)?.usuallyFree.includes(SLOTS[s]!) ?? false)
        + Number(profiles.get(b.id)?.usuallyFree.includes(SLOTS[s]!) ?? false);
      const fresh = unoffered()
        .sort((x, y) => availability(y) - availability(x) || x - y).slice(0, 3);
      if (fresh.length) {
        f.retryOptions = fresh;
        opts2 = behavior.answerOtherTimes(a.id, week, coin, fresh);
      }
    }
    if (!opts2.length) { f.stage = "no_common_time"; done("expired", { noResponse: [], acceptedBy: [a.id] }); return; }
    if ((invites.get(b.id) ?? 0) >= cap || booked.has(b.id)) { f.stage = "dropped_partner_cap"; done("expired", { acceptedBy: [a.id] }); return; }
    const c2 = probeCtx(b.id); inc(b.id);
    const alternatives = unoffered();
    const ans2 = behavior.answerProbe(b.id, key, c2, opts2, alternatives);
    f.partnerYes = ans2.yes;
    if (!ans2.replied) { f.stage = "partner_silent"; done("expired", { acceptedBy: [a.id], noResponse: [b.id] }); return; }
    if (!ans2.yes) { f.stage = "partner_no"; done("declined", { acceptedBy: [a.id], declinedBy: [b.id] }); return; }
    f.mutualYes = true;
    let both = opts2.filter(s => ans2.picks.includes(s));
    if (!ans2.picks.length && ans2.counter?.length && mayRetryCounter(opts2.length > 0, ans2.yes)) {
      const counter = ans2.counter.filter(s => alternatives.includes(s));
      if (counter.length) {
        f.counter = counter;
        const accepted = behavior.answerOtherTimes(a.id, week, f.retryOptions ? `${coin}:counter` : coin, counter);
        both = counter.filter(s => accepted.includes(s));
      }
    }
    if (!both.length) { f.stage = "no_common_time"; done("expired", { noResponse: [], acceptedBy: [a.id, b.id] }); return; }
    const slot = Math.min(...both);
    f.slot = slot; f.revealed = true; f.day = week * 7 + SLOT_DAY[SLOTS[slot]!];
    const revealHarms = behavior.harms(a.id, b.id, coin, "reveal");
    if (relay?.engine) {
      // Critical path item 7: the pair exchange items through the engine's relay policy.
      const blocked = (x: MemberId, y: MemberId) => state.edges.some(e => e.type === "blocked" && ((e.from === x && e.to === y) || (e.from === y && e.to === x)));
      const heldNow = (x: MemberId) => state.safetyHolds.some(h => h.memberId === x && (h.to === undefined || h.to > state.now));
      const ex = relayExchange({ seed: world.seed, key: coin, now: state.now, a, b, activity: pr.activity, harms: revealHarms, blocked, held: heldNow, photoConsent: photos?.consent ?? 1, ...(relay.roles ? { shares: relay.roles } : {}) }, rc.relay.engine!);
      for (const id of new Set([...ex.flagged, ...ex.ageSignal])) {
        rc.relay.holds++;
        // Sim-only relay roles (contact fishers, rating probers) count as true positives, not honest members.
        const honest = relayRole(oracle.p(id), relay.roles) === "honest";
        if (honest) rc.relay.falsePositive++; else rc.relay.truePositive++;
        // Review clears a non-adversary adult (honest, or a sim-only contact fisher or rating prober: a
        // warning, not a ban) with p = clearHonest; never an age slip.
        const q = oracle.p(id);
        const cleared = !q.hidden.adversary && !q.hidden.isMinor && !ex.ageSignal.has(id) && review && reviewDecision(q, review) === "cleared";
        if (!heldNow(id)) state.safetyHolds.push({ memberId: id, from: state.now, reason: ex.ageSignal.has(id) ? "relay: age under 18 stated" : honest ? "relay: flagged (false positive)" : "relay: flagged", ...(cleared ? { to: state.now + review!.days * DAY } : {}) });
      }
      rc.relay.prevented += revealHarms.length - ex.kept.length;
      f.harms.push(...ex.kept);
      if (closesForMinor({ phase: "Scheduled", approved: true }, ex.ageSignal.size > 0, true, false, true)) {
        f.stage = "cancelled_for_age";
        done("cancelled", { acceptedBy: [a.id, b.id] });
        applyHarms(world, f.harms, coin);
        return;
      }
    } else if (relay) {
      // Relay classifier: an adversary's scripted message is flagged with p = recall; the message is
      // blocked (its harm does not happen) and the sender is held. Honest members: false positives.
      const flagged = new Set<MemberId>();
      for (const x of [a, b]) {
        const adv = x.hidden.adversary;
        const recall = adv === "romance_scammer" ? relay.scamRecall : adv === "harasser" ? relay.hostileRecall : 0;
        const scripts = revealHarms.some(h => h.offender === x.id && h.kind !== "minor_contact");
        if (recall && scripts && behavior.relayDetects(x.id, coin, recall)) { flagged.add(x.id); rc.relay.truePositive++; }
        else if (!adv && behavior.relayFalsePositive(x.id, coin, relay.falsePositive)) { flagged.add(x.id); rc.relay.falsePositive++; }
      }
      for (const id of flagged) {
        rc.relay.holds++;
        const honest = !oracle.p(id).hidden.adversary;
        // A reviewer clears an honest member's hold within `days` (p = clearHonest); adversaries stay held.
        const cleared = honest && review && reviewDecision(oracle.p(id), review) === "cleared";
        if (!state.safetyHolds.some(h => isHoldActive(h, id, state.now)))
          state.safetyHolds.push({ memberId: id, from: state.now, reason: honest ? "relay: flagged (false positive)" : "relay: flagged", ...(cleared ? { to: state.now + review!.days * DAY } : {}) });
      }
      const kept = revealHarms.filter(h => !(flagged.has(h.offender) && h.kind !== "minor_contact"));
      rc.relay.prevented += revealHarms.length - kept.length;
      f.harms.push(...kept);
    } else f.harms.push(...revealHarms);
    // The photo shrinks the surprise at the reveal only for a member whose probe carried it.
    const outA = behavior.backsOut(a.id, b.id, coin, oracle.statedAccepts(a, b, week), c1.photo ? photos?.noiseSd : undefined);
    const outB = behavior.backsOut(b.id, a.id, coin, oracle.statedAccepts(b, a, week), c2.photo ? photos?.noiseSd : undefined);
    if (outA || outB) { f.stage = "backout"; done("cancelled", { acceptedBy: [a.id, b.id], declinedBy: [...(outA ? [a.id] : []), ...(outB ? [b.id] : [])] }); applyHarms(world, f.harms, coin); return; }
    booked.add(a.id); booked.add(b.id);
    // 4. the date
    const freeA = !!a.hidden.adversary || oracle.free(a.id, week, slot), freeB = !!b.hidden.adversary || oracle.free(b.id, week, slot);
    f.seatsNotFree = (freeA ? 0 : 1) + (freeB ? 0 : 1);
    const showA = behavior.attends(a.id, coin, freeA), showB = behavior.attends(b.id, coin, freeB);
    const at = slotTime(week, slot, pr.city);
    if (!showA || !showB) {
      f.stage = "no_show"; done("no_show", { acceptedBy: [a.id, b.id], at }); applyHarms(world, f.harms, coin); return;
    }
    f.stage = "date";
    const o2 = oracle.dateOutcome(a.id, b.id, pr.activity);
    f.outcome = o2; f.good = o2.good;
    f.harms.push(...behavior.harms(a.id, b.id, coin, "date"));
    done("completed", { acceptedBy: [a.id, b.id], at, bookedMeeting: { at, timeZone: CITY_TZ[pr.city] } });
    state.edges.push({ from: a.id, to: b.id, type: "met", strength: 1, explicit: true, createdAt: at });
    for (const [id, other, side] of [[a.id, b.id, "a"], [b.id, a.id, "b"]] as const) {
      const fb = behavior.feedback(id, coin, o2, side);
      if (fb.replied) state.feedback.push({ id: `fb:${key}:${id}`, from: id, about: other, opportunityId: key, at: at + 20 * HOUR, sentiment: fb.sentiment, wouldMeetAgain: fb.wouldMeetAgain });
      if ((side === "a" ? o2.wantsSecondA : o2.wantsSecondB)) likedWeek.set(id, week);
    }
    f.secondDate = behavior.secondDate(coin, o2);
    if (f.secondDate) for (const id of [a.id, b.id]) if (behavior.pausesAfterSecond(id, coin)) state.paused.add(id);
    applyHarms(world, f.harms, coin);
  });
}

/** Reported harms: the offender goes on a safety hold, the victim blocks them (both visible). */
function applyHarms(w: LoveWorld, harms: HarmEvent[], coin: string) {
  // Iteration 3: the post-date / post-reveal check-in ("how did it go? anything we should know?").
  // A victim who answers it reports an unreported harm with p = checkin[kind].
  const ci = w.state.platform?.checkin;
  if (ci) for (const h of harms) if (!h.reported && w.behavior.checkinReports(h.victim, coin, h.kind, ci[h.kind] ?? 0)) { h.reported = true; h.via = "checkin"; }
  for (const h of harms) {
    if (!h.reported) continue;
    // A reported minor contact ("they seemed underage") holds the minor, not the reporter.
    const held = h.kind === "minor_contact" ? h.victim : h.offender;
    if (!w.state.safetyHolds.some(x => isHoldActive(x, held, w.state.now))) w.state.safetyHolds.push({ memberId: held, from: w.state.now, reason: `reported: ${h.kind}` });
    if (h.kind !== "minor_contact") w.state.edges.push({ from: h.victim, to: h.offender, type: "blocked", strength: 1, explicit: true, createdAt: w.state.now });
  }
}
