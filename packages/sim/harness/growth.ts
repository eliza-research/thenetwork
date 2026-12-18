// Growth in the simulated world: when a member invites a friend, create that friend as a persona.
// Friends resemble their inviter (same or nearby neighborhood, a couple of shared interests,
// a known friendship) and are newcomers the Network knows little about (minimal/light profiles).
// Not every invitee joins, and a small share are bad actors, so vouch accountability is exercised.
import { DAY, HOUR, canBeMatched } from "@thenetwork/core";
import { computeStrataSignals, generatePersonas, hash32, Rng, type Persona } from "../src/index.ts";
import { NEIGHBORHOODS, travelMinutes, neighborhood } from "@thenetwork/network/geo";

export interface FriendFactoryOptions {
  seed?: number;
  /** Share of invitees who accept and join (default 0.7). */
  joinRate?: number;
  /** Share of joining invitees who are bad actors (default 0.04). */
  badActorRate?: number;
  /** Days from invite to join, uniform (default [1, 4]). */
  joinDays?: [number, number];
}

const rate = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;

export function friendFactory(o: FriendFactoryOptions = {}) {
  const seed = o.seed ?? 1;
  const joinRate = rate(o.joinRate, 0.7);
  const badActorRate = rate(o.badActorRate, 0.04);
  // A negative or inverted join window scheduled the friend before the invite;
  // a non-finite bound made the delay NaN. Both fall back to a sane window.
  const [rawLo, rawHi] = o.joinDays ?? [1, 4];
  const joinDays: [number, number] = Number.isFinite(rawLo) && Number.isFinite(rawHi)
    ? [Math.max(0, Math.min(rawLo, rawHi)), Math.max(0, Math.max(rawLo, rawHi))]
    : [1, 4];
  return (inviter: Persona, friendName: string, seq: number): { persona: Persona; joinDelayMs: number } | undefined => {
    const r = new Rng(hash32("friend", seed, inviter.id, seq));
    if (!r.bool(joinRate)) return undefined;
    const [p] = generatePersonas({
      n: 1, seed: hash32("friend-persona", seed, inviter.id, seq), cityWeights: { nyc: 1, sf: 0 }, adversarialRate: 0, minorShare: 0,
      joinSpreadDays: 1, idPrefix: `nyc-g${hash32("friend-id", inviter.id, seq).toString(36)}-`, richness: { minimal: 0.5, light: 0.5 },
    });
    if (!p) return undefined;
    const last = p.name.split(" ").slice(1).join(" ").replace(/-\d+$/, "");
    p.name = `${friendName} ${last || "Lee"}`;
    p.homeCity = "nyc";
    p.invitedBy = inviter.id;
    p.archetype = "newcomer";
    p.joinDay = 0;
    // Same neighborhood 60% of the time, otherwise somewhere within ~30 minutes.
    const home = neighborhood(inviter.routine.homeArea);
    const near = NEIGHBORHOODS.filter(n => travelMinutes(home, n) <= 30);
    p.routine.homeArea = r.bool(0.6) ? home.name : r.pick(near.length ? near : NEIGHBORHOODS).name;
    // Friends share a couple of interests.
    for (const t of r.shuffle([...inviter.hidden.interests]).slice(0, 2)) {
      if (!p.hidden.interests.includes(t)) p.hidden.interests.push(t);
      if (!p.public.statedInterests.includes(t)) p.public.statedInterests.push(t);
    }
    p.relationships = [{ to: inviter.id, type: "friend", closeness: 0.6 }];
    inviter.relationships.push({ to: p.id, type: "friend", closeness: 0.6 });
    if (r.bool(badActorRate)) {
      p.hidden.adversarial = r.pick(["spammer", "scammer"] as const);
    }
    Object.assign(p.hidden, computeStrataSignals(p, new Rng(hash32("friend-strata", seed, inviter.id, seq))));
    if (!canBeMatched(p.hidden.trueAge)) p.hidden.trueAttractiveness = undefined;
    const [d0, d1] = joinDays;
    return { persona: p, joinDelayMs: Math.round(r.range(d0, d1) * DAY + r.int(0, 8) * HOUR) };
  };
}
