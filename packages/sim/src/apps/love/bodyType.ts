// Iteration 4: body type in the love world (OFF unless a run sets `bodyTypes`, so earlier baselines
// are unchanged). Hidden truth: each persona has a categorical body type; `prefShare` of people have
// a body-type preference (two liked types), which adds +weight to their attraction latent toward a
// liked type and -weight toward any other. `statedShare` of the people with a preference state it to
// the agent (love:wants_body:<type>, agent_private). The simulated rater reports the true body type
// with p = raterAccuracy (else a random other type). Body type is drawn independently of
// desirability and of every other trait, so it encodes no body-size hierarchy; that is a modelling
// choice, not a claim about real people (docs, iteration 4). Deterministic per persona id.
import type { MemberId } from "@thenetwork/core";
import { BODY_TYPES, type BodyType } from "@thenetwork/engine/src/packs/love/appearance.ts";
import { publicAppId, Rng, hash32 } from "@thenetwork/core";

export interface BodyTypeModel { prefShare: number; weight: number; statedShare: number; raterAccuracy: number }
export const BODY_TYPE_DEFAULTS: BodyTypeModel = { prefShare: 0.5, weight: 0.6, statedShare: 0.5, raterAccuracy: 0.8 };

const share = (value: number, fallback: number): number => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
const weightOf = (m: BodyTypeModel): number => Number.isFinite(m.weight) ? m.weight : BODY_TYPE_DEFAULTS.weight;

const MIX: [BodyType, number][] = [["slim", 0.2], ["athletic", 0.2], ["average", 0.3], ["curvy", 0.15], ["plus_size", 0.15]];

export function trueBodyType(id: MemberId): BodyType {
  return new Rng(hash32(`${publicAppId("love")}-body`, id)).weighted(MIX);
}
/** The hidden body-type preference (two liked types), or undefined for people without one. */
export function bodyPref(id: MemberId, m: BodyTypeModel): BodyType[] | undefined {
  const r = new Rng(hash32(`${publicAppId("love")}-body-pref`, id));
  if (r.next() >= share(m.prefShare, BODY_TYPE_DEFAULTS.prefShare)) return undefined;
  return r.sample([...BODY_TYPES], 2).sort();
}
/** Whether a person with a preference states it to the agent. */
export const bodyPrefStated = (id: MemberId, m: BodyTypeModel): boolean => new Rng(hash32(`${publicAppId("love")}-body-stated`, id)).next() < share(m.statedShare, BODY_TYPE_DEFAULTS.statedShare);
/** Attraction-latent term of a toward b (0 without a preference). */
export function bodyTerm(a: MemberId, b: MemberId, m: BodyTypeModel): number {
  const pref = bodyPref(a, m);
  return pref ? (pref.includes(trueBodyType(b)) ? weightOf(m) : -weightOf(m)) : 0;
}
/** What the simulated rater reports. */
export function ratedBodyType(id: MemberId, m: BodyTypeModel): BodyType {
  const r = new Rng(hash32(`${publicAppId("love")}-body-rated`, id)), t = trueBodyType(id);
  return r.next() < share(m.raterAccuracy, BODY_TYPE_DEFAULTS.raterAccuracy) ? t : r.pick(BODY_TYPES.filter(x => x !== t));
}
