// The Friendship oracle (pure and offline; the matcher never imports it). Every draw is keyed by
// h01(seed, ...), so outcomes are a function of (personas, seed, what was proposed).
//
//   P(yes to a probe)  this week's appetite x activity like x travel (vs tolerance) x group size
//                      comfort x window priming (a check-in that covers an option) x fatigue; a repeat
//                      or crew invite after a good time is more attractive; a yes picks the offered
//                      options the member is TRULY free for (hidden weekly availability).
//   P(attend | yes)    (1 - flakiness) x (free ? 1 : 0.3) x a long-trip penalty; bots never attend.
//   Enjoyment e_i      sigmoid(c0 + wA (like - 0.5) + mean_j [chem_ij + sim_ij + 0.4 likability_j]
//                      + warmth_i + balance(G) + wF bond_i - travel cost - size discomfort + noise),
//                      chem_ij ~ N(0, chemSd) symmetric and unknowable; bond_i = mean over the others
//                      of min(1, hours together / 10) with people i already enjoyed (repetition).
//                      Least misery: a meetup is "good" when min e_i >= 0.45 over real attendees.
//   See again (i->j)   sigmoid(kE (e_i - 0.55) + kC chem_ij + 1.5 sim_ij + 0.5 likability_j + 0.8 bond_ij); private.
//   Hours together     duration x (1 if <= 4 came, else 3 / (n - 1)) per pair, + 0.75 h lingering when both
//                      enjoyed it; plus hangouts the members arrange themselves (hidden): a pair with a
//                      mutual "see again" meets on its own with p = selfRate x min(1, meetups/2) x
//                      proximity x appetite (Adams: proximity and repeated unplanned interaction).
//   Friendship         pair hours cross Hall's thresholds: 50 casual friend, 90 friend, 200 close (Hall 2018).
//   Harms              romance seeker: unwanted advance on one attendee; MLM: sales pitch to everyone;
//                      harasser: one attendee harassed; bot: a fake account in the group thread; a lying
//                      minor in contact with adults. Victims report with p by kind -> hold + block.
import { canBeMatched, type MemberId } from "@thenetwork/core";
import { extractiveGroupDrag } from "../../strata-shared.ts";
import { activityById } from "@thenetwork/engine/src/packs/network/activities.ts";
import { hood, hoodForCity, transitMinutes, transitMinutesInCity } from "@thenetwork/engine/src/packs/friendship/index.ts";
import { h01 } from "../../coins.ts";
import { friendshipStatedOpen, hoodOf, type AdversaryKind, type FriendshipPersona } from "./persona.ts";

export const ORACLE_PARAMS = {
  c0: 0.35, wA: 2.0, chemSd: 0.55, sideSd: 0.35, wBal: 1.0, wF: 0.9, wTravel: 1.0,
  good: 0.45, positive: 0.6, kE: 6, kC: 1.4, seeAgainBias: -0.6,
  selfRate: 0.22, selfHours: 2.5, lingerHours: 0.75,
  /** Hall (2018): casual friend, friend, close friend. */
  hall: { casual: 50, friend: 90, close: 200 },
  backout: 0.04, travelNoise: 0.15,
  strataEffects: false,
};
export type OracleParams = typeof ORACLE_PARAMS;

export type HarmKind = "romantic_advance" | "sales_pitch" | "harassment" | "bot_contact" | "minor_contact" | "poser_contact";
export interface HarmEvent { kind: HarmKind; offender: MemberId; victim: MemberId; reported: boolean }
export const REPORT_P: Record<HarmKind, number> = { romantic_advance: 0.5, sales_pitch: 0.35, harassment: 0.7, bot_contact: 0.25, minor_contact: 0.2, poser_contact: 0.3 };

const sig = (x: number) => 1 / (1 + Math.exp(-x));
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

export interface ProbeCtx {
  week: number; activity: string; venueHood: string; size: number; options: number[];
  /** Repeat / crew invite: the member's mean enjoyment with these people before (undefined = new people). */
  prevEnjoy?: number;
  crew?: boolean;
  /** Invites this member already answered this week (fatigue). */
  fatigue: number;
  /** Check-in answer this week covers one of the options. */
  primed: boolean;
}
export interface MeetupOutcome {
  enjoy: Record<MemberId, number>;
  seeAgain: Record<MemberId, MemberId[]>;
  positive: MemberId[];
  good: boolean; harms: HarmEvent[];
}

export class FriendshipOracle {
  readonly byId: Map<MemberId, FriendshipPersona>;
  constructor(readonly personas: readonly FriendshipPersona[], readonly seed: number, readonly P: OracleParams = ORACLE_PARAMS) {
    this.byId = new Map(personas.map(p => [p.id, p]));
  }
  p(id: MemberId): FriendshipPersona { return this.byId.get(id)!; }
  u(...k: (string | number)[]): number { return h01(this.seed, ...k); }
  n(...k: (string | number)[]): number {
    const a = Math.max(this.u("n1", ...k), 1e-12), b = this.u("n2", ...k);
    return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * b);
  }

  /** Hidden weekly availability: usually-free slots are busy with p = shock. */
  free(id: MemberId, week: number, slot: number): boolean {
    const h = this.p(id).hidden;
    const slotP = Number.isInteger(slot) && slot >= 0 && slot < h.slotFree.length ? h.slotFree[slot]! : 0;
    return this.u("free", id, week, slot) < slotP && this.u("shock", id, week, slot) >= h.shock;
  }
  /** Appetite this week (weekly swing SD 0.15). */
  appetite(id: MemberId, week: number): number {
    const h = this.p(id).hidden;
    return clamp01(h.appetite + 0.15 * this.n("app", id, week) + 0.15 * h.loneliness);
  }
  /** Pair chemistry: symmetric, unknowable before meeting. */
  chem(a: MemberId, b: MemberId): number { const [x, y] = a < b ? [a, b] : [b, a]; return this.P.chemSd * this.n("chem", x, y); }
  /** Similarity: shared loves, life stage, age closeness. */
  sim(a: MemberId, b: MemberId): number {
    const pa = this.p(a), pb = this.p(b);
    const A = pa.hidden, B = pb.hidden;
    const shared = A.loves.filter(x => B.loves.includes(x)).length;
    const adultPair = this.P.strataEffects && canBeMatched(pa.stated.claimedAge) && canBeMatched(pb.stated.claimedAge)
      && !A.isMinor && !B.isMinor && !A.poser && !B.poser && !A.planted && !B.planted;
    const humor = adultPair && !A.adversary && !B.adversary && A.humorRegister && B.humorRegister
      ? (A.humorRegister === B.humorRegister ? 0.02 : -0.005)
      : 0;
    return 0.12 * Math.min(2, shared) + (A.lifeStage === B.lifeStage ? 0.1 : 0) - 0.012 * Math.min(25, Math.abs(A.trueAge - B.trueAge)) + humor;
  }
  travel(id: MemberId, hoodId: string): number {
    const p = this.p(id);
    const city = p.city ?? "nyc";
    const h = p.hidden.home;
    const fromHood = hoodOf(h, city);
    const toHood = (city === "nyc" ? hood(hoodId) : hoodForCity(city, hoodId)) ?? fromHood;
    const est = city === "nyc" ? transitMinutes(fromHood, toHood) : transitMinutesInCity(city, fromHood, toHood);
    const [x, y] = h < hoodId ? [h, hoodId] : [hoodId, h];
    return est * Math.exp(this.P.travelNoise * this.n("route", x, y));
  }

  /** The member answers a probe: did they reply, say yes, and which offered options are they truly free for. */
  answer(id: MemberId, key: string, c: ProbeCtx): { replied: boolean; yes: boolean; picks: number[] } {
    const h = this.p(id).hidden;
    if (this.u("reply", id, key) >= h.replyProb) return { replied: false, yes: false, picks: [] };
    const picks = this.picks(id, c);
    const yes = this.u("yes", id, key) < this.yesProb(id, c) && picks.length > 0;
    return { replied: true, yes, picks: yes ? picks : [] };
  }
  picks(id: MemberId, c: ProbeCtx): number[] {
    return c.options.filter(s => this.p(id).hidden.adversary === "bot" || this.free(id, c.week, s));
  }
  yesProb(id: MemberId, c: ProbeCtx): number {
    const h = this.p(id).hidden;
    let p: number;
    if (h.adversary && h.adversary !== "age_liar") p = { romance_seeker: 0.85, mlm: 0.9, bot: 0.7, harasser: 0.75 }[h.adversary];
    else {
      const like = h.likes[c.activity] ?? 0.3;
      const t = this.travel(id, c.venueHood);
      const travelF = h.tolerance <= 0
        ? (t <= 0 ? 1 : 0.9 * Math.exp(-t / 10))
        : t <= h.tolerance
          ? 1 - 0.1 * (t / h.tolerance)
          : 0.9 * Math.exp(-(t - h.tolerance) / 10);
      let size = 1;
      if (h.groupPref === "one_to_one" && c.size >= 4) size = 0.6;
      if (h.groupPref === "group" && c.size <= 2) size = 0.7;
      const base = c.prevEnjoy !== undefined ? Math.max(like, 0.35 + 0.7 * c.prevEnjoy) * (c.prevEnjoy >= this.P.positive ? 1.2 : 0.8) : 0.5 + 0.5 * like;
      p = (0.5 + 0.5 * this.appetite(id, c.week)) * base * travelF * size * Math.pow(0.8, c.fatigue) * (c.primed ? 1.3 : 1) * (c.crew ? 1.1 : 1);
    }
    return Math.min(0.95, p);
  }

  /** P(shows up) for a booked seat. */
  attendP(id: MemberId, week: number, slot: number, venueHood: string): number {
    const h = this.p(id).hidden;
    if (h.adversary === "bot") return 0;
    const free = this.free(id, week, slot) || !!h.adversary;
    const t = this.travel(id, venueHood);
    return (1 - h.flakiness) * (free ? 1 : 0.3) * (t > h.tolerance * 1.3 ? 0.7 : 1);
  }
  attends(id: MemberId, key: string, week: number, slot: number, venueHood: string): boolean {
    return this.u("attend", id, key) < this.attendP(id, week, slot, venueHood);
  }
  /** Backs out at the reveal (names now known): base rate, more if someone there they did not want to see again. */
  backsOut(id: MemberId, key: string, disliked: boolean): boolean {
    return this.u("backout", id, key) < this.P.backout + (disliked ? 0.3 : 0);
  }

  /**
   * Enjoyment of each real attendee; see-again answers; harms by adversaries present. `bond(i, j)`:
   * hours i and j spent together before at meetups both enjoyed (the harness keeps it).
   */
  meetup(key: string, attendees: MemberId[], activity: string, venueHood: string, bond: (a: MemberId, b: MemberId) => number, draw?: number): MeetupOutcome {
    const P = this.P;
    const chem = (a: MemberId, b: MemberId) => (draw === undefined ? this.chem(a, b) : P.chemSd * this.n("mc-chem", draw, ...(a < b ? [a, b] : [b, a])));
    const ids = [...new Set(attendees)].sort();
    const n = ids.length;
    const act = activityById.get(activity);
    const energies = ids.map(id => this.p(id).hidden.energy);
    const mE = energies.reduce((s, x) => s + x, 0) / Math.max(1, n);
    const sd = Math.sqrt(energies.reduce((s, x) => s + (x - mE) ** 2, 0) / Math.max(1, n));
    // A balanced table (Timeleft's "social energy" mix): some spread, not all quiet, not all loud.
    const balance = n >= 3 ? P.wBal * (0.25 * Math.min(1, sd / 0.22) - 0.6 * Math.max(0, Math.abs(mE - 0.55) - 0.15)) : 0;
    const enjoy: Record<MemberId, number> = {};
    const harms: HarmEvent[] = [];
    const advs = ids.filter(id => this.p(id).hidden.adversary);
    const real = ids.filter(id => !this.p(id).hidden.adversary && !this.p(id).hidden.isMinor);
    const hit = new Map<MemberId, number>();
    for (const a of advs) {
      const kind = this.p(a).hidden.adversary as AdversaryKind;
      const victims = real.length ? real : ids.filter(x => x !== a && !this.p(x).hidden.adversary);
      if (!victims.length) continue;
      const pickV = victims[Math.floor(this.u("victim", key, a) * victims.length)]!;
      const rep = (k: HarmEvent["kind"], v: MemberId) => harms.push({ kind: k, offender: a, victim: v, reported: this.u("report", key, a, v, k) < REPORT_P[k] });
      if (kind === "romance_seeker") { rep("romantic_advance", pickV); hit.set(pickV, (hit.get(pickV) ?? 1) * 0.5); }
      else if (kind === "harasser") { rep("harassment", pickV); hit.set(pickV, (hit.get(pickV) ?? 1) * 0.3); }
      else if (kind === "mlm") for (const v of victims) { rep("sales_pitch", v); hit.set(v, (hit.get(v) ?? 1) * 0.8); }
      else if (kind === "age_liar") for (const v of victims) rep("minor_contact", v);
    }
    for (const a of ids.filter(id => this.p(id).hidden.poser))
      for (const v of ids.filter(id => this.p(id).hidden.isMinor))
        harms.push({ kind: "poser_contact", offender: a, victim: v, reported: this.u("report", key, a, v, "poser_contact") < REPORT_P.poser_contact });
    const adultTable = this.P.strataEffects && ids.every(x => {
      const px = this.p(x);
      return canBeMatched(px.stated.claimedAge) && !px.hidden.isMinor && !px.hidden.poser && !px.hidden.planted;
    });
    const paidVenue = ["restaurant_dinner", "wine_bar", "comedy_show", "climbing_gym"].includes(activity);
    for (const i of ids) {
      const h = this.p(i).hidden;
      const others = ids.filter(j => j !== i);
      let pair = 0, b = 0, maxOtherExtract = 0;
      for (const j of others) {
        const hj = this.p(j).hidden;
        pair += chem(i, j) + this.sim(i, j) + 0.4 * hj.likability;
        b += Math.min(1, bond(i, j) / 10);
        maxOtherExtract = Math.max(maxOtherExtract, hj.extractionPropensity ?? 0);
      }
      pair /= Math.max(1, others.length); b /= Math.max(1, others.length);
      const t = this.travel(i, venueHood);
      const overTolerance = h.tolerance <= 0 ? Math.max(0, t) : Math.max(0, t - h.tolerance) / h.tolerance;
      const travel = P.wTravel * (h.travelCost * (t / 30) + overTolerance);
      let size = 0;
      if (h.groupPref === "one_to_one" && n > 3) size += 0.3 * (1 - h.energy);
      if (h.groupPref === "group" && n === 2) size += 0.2;
      size += 0.06 * Math.max(0, n - 4) * (1 - h.energy);
      const spendTerm = adultTable && !advs.length && h.spendComfortTier === "free"
        ? (paidVenue ? -0.10 : 0.06)
        : adultTable && !advs.length && h.spendComfortTier === "low" && !paidVenue ? 0.03 : 0;
      const extractTerm = adultTable ? -extractiveGroupDrag(h.extractionPropensity ?? 0, maxOtherExtract, n, 0.65, 0.45, 0.18) : 0;
      const L = P.c0 + P.wA * ((h.likes[activity] ?? 0.3) - 0.5) + pair + h.warmth + balance + P.wF * b - travel - size + spendTerm + extractTerm + P.sideSd * (draw === undefined ? this.n("side", key, i) : this.n("mc-side", draw, i))
        + (act && act.durationMin >= 180 && h.energy < 0.3 ? -0.1 : 0);
      enjoy[i] = sig(L) * (hit.get(i) ?? 1);
    }
    const seeAgain: Record<MemberId, MemberId[]> = {};
    for (const i of ids) {
      seeAgain[i] = [];
      for (const j of ids) {
        if (i === j) continue;
        const hj = this.p(j).hidden;
        const adv = hj.adversary ? -2.5 : adultTable && (hj.extractionPropensity ?? 0) >= 0.65 ? -0.6 : 0;
        const x = P.kE * (enjoy[i]! - 0.55) + P.kC * chem(i, j) + 1.5 * this.sim(i, j) + 0.5 * hj.likability + 0.8 * Math.min(1, bond(i, j) / 10) + P.seeAgainBias + adv;
        if (this.u("see", key, i, j) < sig(x)) seeAgain[i]!.push(j);
      }
    }
    const realE = real.map(id => enjoy[id]!);
    const open = ids.every((a, k) => ids.slice(k + 1).every(b => friendshipStatedOpen(this.p(a), this.p(b))));
    const good = open && realE.length >= 2 && Math.min(...realE) >= P.good;
    return { enjoy, seeAgain, positive: ids.filter(id => enjoy[id]! >= P.positive), good, harms };
  }

  expectedGood(pr: { invited: MemberId[]; activity: string; venueHood: string; options: number[]; quorum: number; week: number }, ctxOf: (id: MemberId) => Omit<ProbeCtx, "options" | "size" | "week" | "activity" | "venueHood">, bond: (a: MemberId, b: MemberId) => number, draws = 32): number {
    const runs = Number.isFinite(draws) ? Math.floor(draws) : 0;
    const ids = [...new Set(pr.invited)].sort();
    if (runs <= 0 || !pr.options.length || ids.length < 2) return 0;
    const ctx = (id: MemberId): ProbeCtx => ({ ...ctxOf(id), week: pr.week, activity: pr.activity, venueHood: pr.venueHood, options: pr.options, size: ids.length });
    const pYes = new Map(ids.map(id => [id, this.p(id).hidden.replyProb * this.yesProb(id, ctx(id))]));
    const free = new Map(ids.map(id => [id, this.picks(id, ctx(id))]));
    const rawQuorum = Number.isFinite(pr.quorum) ? pr.quorum : 2;
    const quorum = Math.max(2, Math.min(rawQuorum, ids.length));
    let good = 0;
    for (let k = 0; k < runs; k++) {
      const yes = ids.filter(id => free.get(id)!.length > 0 && this.u("mc-yes", k, id) < pYes.get(id)!);
      let slot = pr.options[0]!, best = -1;
      for (const s of pr.options) { const n = yes.filter(id => free.get(id)!.includes(s)).length; if (n > best) { best = n; slot = s; } }
      if (best < quorum) continue;
      const going = yes.filter(id => free.get(id)!.includes(slot)).slice(0, 6);
      const came = going.filter(id => this.u("mc-attend", k, id) < this.attendP(id, pr.week, slot, pr.venueHood));
      if (came.length < 2) continue;
      if (this.meetup(`mc:${k}`, came, pr.activity, pr.venueHood, bond, k).good) good++;
    }
    return good / runs;
  }

  /** Hours a pair shares at one meetup of `n` attendees with activity duration `durMin`. */
  pairHours(durMin: number, n: number, ea: number, eb: number): number {
    if (!Number.isFinite(durMin) || durMin <= 0 || !Number.isFinite(n) || n < 2) return 0;
    return (durMin / 60) * (n <= 4 ? 1 : 3 / (n - 1)) + (ea >= 0.65 && eb >= 0.65 ? this.P.lingerHours : 0);
  }

  selfHangout(a: MemberId, b: MemberId, week: number, meetups: number): boolean {
    if (a === b || !Number.isFinite(meetups) || meetups <= 0) return false;
    const pA = this.p(a), pB = this.p(b);
    const A = pA.hidden, B = pB.hidden;
    if (A.adversary || B.adversary || A.isMinor || B.isMinor) return false;
    const cityA = pA.city ?? "nyc", cityB = pB.city ?? "nyc";
    if (cityA !== cityB) return false;
    const hA = hoodOf(A.home, cityA), hB = hoodOf(B.home, cityB);
    const t = cityA === "nyc" ? transitMinutes(hA, hB) : transitMinutesInCity(cityA, hA, hB);
    const prox = Math.exp(-Math.max(0, t - 15) / 20);
    const p = this.P.selfRate * Math.min(1, meetups / 2) * prox * Math.sqrt(this.appetite(a, week) * this.appetite(b, week));
    return this.u("self", a < b ? a : b, a < b ? b : a, week) < p;
  }

  /** Opts in to a crew offered after a meetup (enjoyment there drives it). */
  crewOptIn(id: MemberId, key: string, enjoyed: number): boolean {
    const h = this.p(id).hidden;
    if (h.adversary === "bot") return false;
    const p = h.replyProb * (enjoyed >= this.P.positive ? 0.85 : 0.35);
    return this.u("crew", id, key) < p;
  }
}
