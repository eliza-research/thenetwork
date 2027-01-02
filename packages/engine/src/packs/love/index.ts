import { canBeMatched } from "@thenetwork/core";
import {
  compatibilityQuestionDue, compatibilityTypeQuestionDue, requiredQuestionDue, loveOptionalQuestionAllowed, loveQuestionSubject, loveQuestionTrack, widerRadiusQuestion, wideningPoolEligible,
} from "../../../../core/src/generated/engineAsks.ts";
import { DEFAULT_ATTENTION, GENERATOR_NAMES, resolveConfig, type AttentionConfig, type EngineConfig, type EngineConfigInput } from "../../config.ts";
import type { AppPack, EligibilityPolicy } from "../../pack.ts";
import type { World } from "../../world.ts";
import { loveAssign } from "./assign.ts";
import { ageBand, distancePhrase, LOVE_ASK_QUESTIONS, LOVE_FACET_PHRASE, LOVE_LANE_ACTIVITY, LOVE_SAFE_FALLBACK, loveProbeText } from "./copy.ts";
import { makeRadiusGeo, mutualMarkets } from "./geo.ts";
import { loveCandidateCount, loveGenerators, loveVectors } from "./generators.ts";
import { limitMiles } from "./geo.ts";
import { loveOptions, type DeepPartial, type LovePackOptions } from "./options.ts";
import { loveProfiles } from "./profile.ts";
import { missingFields, needsBasics, reviewReason, LOVE_CANDIDATE_PRE_RULES, LOVE_LANE, loveMemberRules, lovePairRules } from "./rules.ts";
import { loveJudge } from "./judge.ts";
import { distanceBand } from "./zips.ts";

export const LOVE_PACK_VERSION = "love-pack-2.0.0";

export const LOVE_ENGINE_CONFIG: EngineConfigInput = {
  cities: ["sf", "nyc", "la", "chicago", "miami"],
  timezones: { sf: "America/Los_Angeles", nyc: "America/New_York", la: "America/Los_Angeles", chicago: "America/Chicago", miami: "America/New_York" },
  windowDays: 7, minOverlapHours: 3, ageMin: 18,
  budgets: { normal: { limit: 2, periodDays: 7 }, open: { limit: 2, periodDays: 7 }, receiving: { limit: 2, periodDays: 7 } },
  thresholds: { byState: { open: 0, normal: 0, quiet: 0, receiving: 0 }, byCategory: { romance: 0, help: 0, growth: 0 }, useByGenerator: false, exploration: 0 },
  floors: { fit: 0, mutualBenefit: 0, confidence: 0, maxSocialRisk: 1, judgeDimension: 0 },
  weights: { fit: 0, mutualBenefit: 1, warmPath: 0, novelty: 0.03, timingFit: 0.04, activationCost: 0, interruptionCost: 0.04, load: 0, repetition: 0.05, socialRisk: 0.06 },
  generators: Object.fromEntries(GENERATOR_NAMES.map(g => [g, false])) as Record<(typeof GENERATOR_NAMES)[number], boolean>,
  exploration: { rate: 0, maxShare: 0.15 },
  romance: { requireStatedPrefs: true },
  dispatch: { skipOpenOpportunities: true, billOnlySent: true },
  personalGrowthAsHobby: false,
};

export const LOVE_ENGINE_DEFAULTS: EngineConfig = resolveConfig(LOVE_ENGINE_CONFIG);

const LOVE_ATTENTION: AttentionConfig = { ...DEFAULT_ATTENTION, romanceInDigest: false };

export function makeLovePack(over: DeepPartial<LovePackOptions> = {}): AppPack & { options: LovePackOptions } {
  const o = loveOptions(over);
  const eligibility: EligibilityPolicy = {
    minMatchAge: 18,
    accountTiers: [{ minAge: 13, maxAge: 17, matchable: false, label: "member under 18 (never matched)" }],
    memberRules: loveMemberRules(o),
    pairRules: lovePairRules(o),
    candidatePreRules: LOVE_CANDIDATE_PRE_RULES,
    candidatePostRules: [],
  };
  const prof = (w: World) => loveProfiles(w.input);
  return {
    id: "love",
    version: LOVE_PACK_VERSION,
    options: o,
    ontology: {
      lanes: [{ id: LOVE_LANE, minors: "never", neverInPlans: true }],
      contributorRoles: new Set(),
      warmEdges: new Set(),
      funnelProbe: { lane: LOVE_LANE, role: "peer" },
      objectives: [{ id: "love", pattern: /\bdate|dating|romance\b/i, needs: [], interests: [], romance: true }],
      objectivesFor: () => [],
      constraints: fs => {
        const tags = fs.flatMap(f => f.tags);
        const prefix = "love:dealbreaker:";
        const dealbreakers = tags.flatMap(t => t.startsWith(prefix) ? [t.slice(prefix.length)] : []);
        const rt = tags.filter(t => t.startsWith("romance:"));
        if (!rt.length) return { dealbreakers };
        const romance = { is: [] as string[], seeks: [] as string[], ageMin: 18, ageMax: 120 };
        for (const t of rt) {
          const [, k, v] = t.split(":");
          if (k === "is" && v) romance.is.push(v);
          if (k === "seeks" && v) romance.seeks.push(v);
          if (k === "age" && v) { const [lo, hi] = v.split("-").map(Number); romance.ageMin = lo ?? 18; romance.ageMax = hi ?? 120; }
        }
        return { dealbreakers, romance };
      },
      isHost: () => false,
    },
    eligibility,
    geo: makeRadiusGeo(o),
    generators: loveGenerators(o),
    vectors: loveVectors(o),
    scoring: {
      socialRisk: (_c, v) => v + 0.1,
    },
    selection: {
      assign: (w, scored, ctx) => loveAssign(o, w, scored, ctx),
      askQuestions: LOVE_ASK_QUESTIONS,
      extraAsksEnabled: () => o.asks || o.compatAsks,
      extraAsks: (w, id, mi, lastAsk, add) => {
        const p = loveProfiles(w.input).get(id);
        if (!p || !loveQuestionSubject(p.adult, p.optedIn, p.paused, w.holds.has(id)) || reviewReason(p, o)) return;
        const intent = mi.intents.find(i => i.category === LOVE_LANE);
        const fs = missingFields(p, o);
        if (loveQuestionTrack(fs.length > 0) === "RequiredQuestions") {
          for (const f of fs) {
            const reason = `love_${f}`;
            if (requiredQuestionDue(w.now - lastAsk([reason]), p.askCounts[reason] ?? 0, o.maxAsksPerField)) add(reason, intent?.id);
          }
          return;
        }
        const degree = loveCandidateCount(w, id);
        const hasCandidate = Number.isFinite(degree) && degree > 0;
        const available = w.cfg.budgets[mi.m.state].limit - mi.recentProactive;
        let planned = 0;
        const offer = (reason: string) => {
          if (!loveOptionalQuestionAllowed(hasCandidate, available, planned)) return;
          add(reason, intent?.id);
          planned++;
        };
        if (wideningPoolEligible(o.widen.enabled, degree, o.widen.maxDegree)
          && widerRadiusQuestion(limitMiles(p, o) ?? Infinity, o.widen.miles, !!p.askCounts.love_widen)) offer("love_widen");
        if (!o.compatAsks) return;
        if (needsBasics(p) && compatibilityQuestionDue(w.now - lastAsk(["love_basics"]))) offer("love_basics");
        if (compatibilityTypeQuestionDue(o.typeAsk, !p.wants || !p.self, w.now - lastAsk(["love_type"]))) offer("love_type");
      },
    },
    consent: {
      default: { kind: "probe_first", order: "parallel", reveal: "opt_out", anonymousProbe: true },
      byKind: {},
    },
    attention: {
      config: LOVE_ATTENTION,
      shipsAloneLane: LOVE_LANE,
      noWarmMentionLanes: [LOVE_LANE],
      itemGate: (m, it) => (it.category === LOVE_LANE && (!canBeMatched(m.age) || !(m.categoriesOptIn ?? [LOVE_LANE]).includes(LOVE_LANE)) ? "romance_not_allowed" : null),
      probeAllowed: (lane, n) => lane === LOVE_LANE && n === 1,
      laneActivity: LOVE_LANE_ACTIVITY,
      probeText: (ctx, activity, attribute) => loveProbeText(ctx, activity, attribute),
    },
    explain: {
      facetPhrase: LOVE_FACET_PHRASE,
      leadBits: (w, c, me) => {
        const P = prof(w);
        const other = c.participants.find(x => x !== me)!;
        const mo = w.get(other)!, pm = P.get(me), po = P.get(other);
        const bits: string[] = [];
        const byId = (x: { id: string }, y: { id: string }) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
        const shared = (c.evidence[other] ?? []).map(fid => mo.share.find(f => f.id === fid)).filter(f => !!f).sort(byId)[0];
        const first = mo.m.name.split(/\s+/)[0] ?? mo.m.name;
        if (shared) bits.push(`You both like ${shared.value.replace(/[.\s]+$/, "")}.`);
        else { const f = mo.share.filter(x => x.kind === "interest").sort(byId)[0]; if (f) bits.push(`${first} is into ${f.value.replace(/[.\s]+$/, "")}.`); }
        if (pm && po) {
          const mm = mutualMarkets(pm, po, o, w.pack.geo.markets(w.cfg));
          if (mm.length) bits.push(`${first} (${ageBand(po.age)}) is ${distancePhrase(distanceBand(mm[0]!.miles))}.`);
        }
        if (!bits.length) bits.push(LOVE_SAFE_FALLBACK);
        return bits;
      },
      safeFallback: LOVE_SAFE_FALLBACK,
      publicWords: ["date", "dates", "dating", "first", "they", "their", "they're", "theyre", "check"],
    },
    judge: loveJudge(o),
  };
}


export const lovePack = makeLovePack();

export { loveOptions, LOVE_DEFAULT_OPTIONS, type LovePackOptions } from "./options.ts";
export { loveProfiles, SLOTS, type LoveProfile, type Slot } from "./profile.ts";
export { planFirstDate, planFromInput, probePhotoRefs, PROBE_PHOTO_MAX, PUBLIC_VENUE, type DatePlan, type ProbePhotoRef, type ProbePhotoSubject } from "./plan.ts";
export { distanceBand, cellOfZip, ZIPS as LOVE_ZIPS, type DistanceBand } from "./zips.ts";
export { ageBand, distancePhrase, LOVE_ASK_QUESTIONS, LOVE_PROBE_PHOTO_LINE, loveBookedText, loveCheckInText, loveProbeMessage, loveProbeText } from "./copy.ts";
export { mutualMarkets } from "./geo.ts";
export { adultsOnly, appearanceFacet, appearanceLeak, APPEARANCE_LEAK_PATTERNS, BODY_TYPES, canRatePhotos, ClipAppearanceRater, parseAppearance, photoReadinessDiagnostic, rateMember, VisionLlmAppearanceRater, VISION_RATER_SYSTEM, type AppearanceRater, type AppearanceScore, type BodyType, type ClefAuxFeatureRow, type PhotoReadinessCode, type PhotoReadinessDiagnostic, type PhotoRef, type RatingSubject, type VisionChat } from "./appearance.ts";
export { CLEF_FEATURES, CLEF_MODEL_IDS, CLEF_PRICE_PER_M_INPUT, CLEF_QUESTIONS, ClefError, clefFeatures, clefFeatureRow, clefFeatureNames, clefRun, applyHead, makeClefRater, makeClefRaterFromEnv, WorkersAIClefRater, type ClefModel, type ClefRaterOptions, type ClefCallOptions, type ClefRequest, type ClefFetch } from "./clef.ts";
export { DEFAULT_CLEF_WEIGHTS, loadClefWeights, validateClefWeights, type ClefWeights } from "./clefWeights.ts";
export { biasMonitor, ratingQuintiles, type BiasReport, type MemberOutcome } from "./biasMonitor.ts";
export { loveTags, firstOf, LOVE_GENERATOR, loveVectors } from "./generators.ts";
export { extractLoveProfile, extractLoveProfileLLM, llmLoveReader, loveReaderPrompt, validateLoveReading, loveOnboardTags, seeksAnswerOf, transAnswerOf, transStatusOf, readMessage, emptyOnboarding, hardFilled, hasField, coarsePlace, HARD_FIELDS, DEALBREAKER_IDS, LOVE_ACTIVITY_IDS, LLM_FILL_BELOW, type LoveOnboarding, type OnboardField, type HardField, type Field, type Evidence, type Distance, type Location, type ExtractOptions, type LoveReader, type LoveTag, type Dealbreaker, type LoveActivity } from "./extract.ts";
export { readBack, readBackFacts, applyCorrection, nextQuestion, markAsked, hardComplete, LOVE_ONBOARD_QUESTIONS, LOVE_READBACK, READBACK_FIELDS, MAX_ASKS_PER_QUESTION, type ReadBackFact } from "./onboard.ts";
export { loveJudge, loveJudgeContext, LOVE_JUDGE_SYSTEM, LOVE_JUDGE_VERSION } from "./judge.ts";
export { loveHardPairCurrent } from "./rules.ts";
export { loveRedLinesOf } from "./score.ts";
