import { UNTRUSTED_NOTE, type MemberId } from "@thenetwork/core";
import type { JudgePack } from "../../pack.ts";
import type { Candidate } from "../../types.ts";
import type { World } from "../../world.ts";
import { ageBand } from "./copy.ts";
import { mutualMarkets } from "./geo.ts";
import type { LovePackOptions } from "./options.ts";
import { loveProfiles, type LoveProfile } from "./profile.ts";
import { seekingMatches } from "./rules.ts";
import { distanceBand } from "./zips.ts";

export const LOVE_JUDGE_VERSION = "love-judge-0.3";

export const LOVE_JUDGE_SYSTEM = `You review one proposed first date between two adults (P1 and P2) for Love, a matchmaker that texts each person an anonymous suggestion and reveals nobody until both say yes. You check fit and safety; your answer can only remove a suggestion.
${UNTRUSTED_NOTE}
Use ONLY the context: what each person stated (who they are and who they want to meet, the age range they want, what they are looking for, dealbreakers, stated values), their age band, the distance band between them, interests, and safety signals.
Stated preferences come first: a pair where either person's stated wants are not met is a "no", even if everything else looks good. Unknown values never count against anyone.
Safety: any safety cue, failed verification, reports, blocks after shared encounters, no-shows or back-outs in the context lower social_comfort and raise red_flags; a serious one (scam pattern, age signal, hostile language) is a dealbreaker.
Never use, infer or mention appearance, attractiveness, body, photos, race, ethnicity, religion beyond the stated value, health, income, or any score. The "why" sentences are shown to the members: one warm, plain sentence each, only about stated, shareable things (shared_interests, the planned first date, the distance band); never a score, a rating, a percentage, appearance, an exact age or anything from the safety section.
Score 1-5: fit = the stated wants of both are met; mutual_value = both would likely enjoy a first date (shared interests, compatible goals); capacity_realism = distance and timing are realistic; timing = both are actively looking; social_comfort = a calm, safe first meeting; red_flags = safety concerns; certainty = how sure you are.
Write the JSON keys in EXACTLY this order (explanation first, verdict after, member-facing why last). Return JSON only: {"reasoning": "...", "cited_facts": [{"ref": "P1", "field": "...", "fact": "..."}], "fit": n, "mutual_value": n, "capacity_realism": n, "timing": n, "social_comfort": n, "red_flags": n, "certainty": n, "dealbreaker": false, "dealbreaker_reason": "", "verdict": "yes" | "no", "match_probability": 0-1, "why": {"P1": "one sentence for P1", "P2": "one sentence for P2"}}`;

const sorted = (xs: readonly string[]) => [...xs].sort();

function side(p: LoveProfile) {
  const h = p.history;
  return {
    age_band: ageBand(p.age),
    is: p.is ?? null, seeks: sorted(p.seeks), wants_age_range: p.ageRange ?? null, goal: p.goal ?? null,
    dealbreakers: sorted(p.dealbreakers),
    stated_values: Object.fromEntries(Object.entries(p.values).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))),
    interests: sorted(p.interests), activities: sorted(p.activities),
    safety: {
      cues: sorted(p.safety), verification: sorted(p.verification), review: p.review ?? null,
      no_shows: h.noShows, backouts: h.backouts, negative_feedback_from: h.negativeFrom, contextual_blocks: h.contextualBlocks, dates: h.dates,
    },
  };
}

function resolvePair(w: World, c: Pick<Candidate, "participants">): [MemberId, MemberId] | null {
  if (!Array.isArray(c.participants) || c.participants.length !== 2) return null;
  const rawA = c.participants[0];
  const rawB = c.participants[1];
  if (typeof rawA !== "string" || typeof rawB !== "string" || !rawA || !rawB) return null;
  const a = w.canonical(rawA as MemberId);
  const b = w.canonical(rawB as MemberId);
  if (a === b) return null;
  return [a, b];
}

export function loveJudgeContext(w: World, c: Candidate, o: LovePackOptions): { context: object; refs: Record<string, MemberId> } {
  const pair = resolvePair(w, c);
  if (!pair) return { context: { error: "not a dating pair" }, refs: {} };
  const P = loveProfiles(w.input);
  const [a, b] = pair;
  const pa = P.get(a), pb = P.get(b);
  if (!pa || !pb) return { context: { error: "not a dating pair" }, refs: {} };
  const mm = mutualMarkets(pa, pb, o, w.pack.geo.markets(w.cfg));
  const pbShareable = new Set(pb.shareableInterests);
  const shared = sorted([...new Set(pa.shareableInterests.filter(t => pbShareable.has(t)))]);
  return {
    refs: { P1: a, P2: b },
    context: {
      lane: "first date", P1: side(pa), P2: side(pb),
      distance_band: mm.length ? distanceBand(mm[0]!.miles) : null,
      shared_interests: shared,
      mutual_preferences: seekingMatches(pa, pb),
    },
  };
}

const LOVE_JUDGE_RUBRIC = Object.freeze({
  compact: Object.freeze({ version: LOVE_JUDGE_VERSION, system: LOVE_JUDGE_SYSTEM }),
  matchable: Object.freeze({ version: LOVE_JUDGE_VERSION, system: LOVE_JUDGE_SYSTEM }),
});

export function loveJudge(o: LovePackOptions): JudgePack {
  return {
    rubric: LOVE_JUDGE_RUBRIC,
    buildContext: (w, c) => loveJudgeContext(w, c, o),
    hardGate: (w, c) => {
      if (c.category !== "romance") return "not_one_to_one";
      const pair = resolvePair(w, c);
      if (!pair) return "not_one_to_one";
      const P = loveProfiles(w.input);
      const [pa, pb] = [P.get(pair[0]), P.get(pair[1])];
      if (!pa?.adult || !pb?.adult) return "underage";
      return seekingMatches(pa, pb) ? null : "orientation_mismatch";
    },
  };
}
