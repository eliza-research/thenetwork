import { canBeMatched } from "@thenetwork/core";
import { DEFAULT_ATTENTION } from "../../config.ts";
import { cityBucketGeo } from "../../geo.ts";
import type { PackVectors } from "../../match/profile.ts";
import type { AppPack, EligibilityPolicy, GeneratorSpec } from "../../pack.ts";
import { buildPassContext } from "./judgeContext.ts";
import { ACTIVITIES } from "./activities.ts";
import { ASK_QUESTIONS, GENERIC_ACTIVITY, KIND_PHRASE, NETWORK_SAFE_FALLBACK, networkKindBits, networkLeadBits, networkProbeText } from "./copy.ts";
import { NETWORK_GENERATORS } from "./generators.ts";
import { networkOntology } from "./ontology.ts";
import {
  DEEP_PROMPT_VERSION, DEEP_SYSTEM, JUDGE_PROMPT_VERSION, JUDGE_PROMPT_VERSION_V3, JUDGE_SYSTEM, JUDGE_SYSTEM_V3, SCREEN_PROMPT_VERSION, SCREEN_SYSTEM,
} from "./prompts.ts";
import { NETWORK_CANDIDATE_POST_RULES, NETWORK_CANDIDATE_PRE_RULES, NETWORK_MEMBER_RULES, NETWORK_PAIR_RULES, networkHardGate } from "./rules.ts";
import { networkVectors } from "./vectors.ts";

function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return Object.freeze(value.map(v => deepFreezeClone(v))) as unknown as T;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    copy[k] = deepFreezeClone(v);
  }
  return Object.freeze(copy) as T;
}

const NETWORK_ACCOUNT_TIERS = Object.freeze([
  Object.freeze({ minAge: 13, maxAge: 17, matchable: false as const, label: "personal agent (13-17)" }),
]);
const NETWORK_NO_WARM_LANES = Object.freeze(["romance" as const]);
const NETWORK_ACTIVITIES = Object.freeze(ACTIVITIES.map(a => deepFreezeClone(a)));

let elig: EligibilityPolicy | undefined;
const eligibility = (): EligibilityPolicy => (elig ??= Object.freeze({
  minMatchAge: 18,
  accountTiers: NETWORK_ACCOUNT_TIERS,
  memberRules: NETWORK_MEMBER_RULES,
  pairRules: NETWORK_PAIR_RULES,
  candidatePreRules: NETWORK_CANDIDATE_PRE_RULES,
  candidatePostRules: NETWORK_CANDIDATE_POST_RULES,
}));

export const NETWORK_PACK_VERSION = "network-pack-1.0.0";

export const networkPack: AppPack = {
  id: "ntwrk",
  version: NETWORK_PACK_VERSION,
  ontology: networkOntology,
  get eligibility(): EligibilityPolicy { return eligibility(); },
  geo: cityBucketGeo,
  get generators(): readonly GeneratorSpec[] { return NETWORK_GENERATORS; },
  get vectors(): PackVectors { return networkVectors; },
  scoring: {
    novelty: (c, v) => (c?.kind === "second_encounter" ? 0.4 : (Number.isFinite(v) ? v : 0)),
    socialRisk: (c, v) => {
      const base = Number.isFinite(v) ? v : 0;
      return c?.category === "romance" ? base + 0.1 : base;
    },
  },
  selection: {
    askQuestions: ASK_QUESTIONS,
  },
  consent: {
    default: Object.freeze({ kind: "probe_first" as const, order: "wanter_first" as const, reveal: "opt_out" as const, anonymousProbe: true as const }),
    byKind: Object.freeze({
      group: Object.freeze({ kind: "group_rsvp" as const, quorum: 3, lateJoinHours: 6 }),
      event_coattend: Object.freeze({ kind: "group_rsvp" as const, quorum: 2, lateJoinHours: 6 }),
    }),
  },
  attention: {
    config: DEFAULT_ATTENTION,
    shipsAloneLane: "romance",
    noWarmMentionLanes: NETWORK_NO_WARM_LANES,
    itemGate: (m, it) => {
      if (!it || it.category !== "romance") return null;
      if (!m || !canBeMatched(m.age) || !Array.isArray(m.categoriesOptIn) || !m.categoriesOptIn.includes("romance")) {
        return "romance_not_allowed";
      }
      return null;
    },
    probeAllowed: (lane, othersCount) => !(lane === "romance" && othersCount !== 1),
    laneActivity: GENERIC_ACTIVITY,
    probeText: (ctx, activity, a, ar) => networkProbeText(ctx, activity, a, ar),
  },
  judge: {
    screen: Object.freeze({ version: SCREEN_PROMPT_VERSION, system: SCREEN_SYSTEM }),
    rubric: Object.freeze({
      compact: Object.freeze({ version: JUDGE_PROMPT_VERSION, system: JUDGE_SYSTEM }),
      matchable: Object.freeze({ version: JUDGE_PROMPT_VERSION_V3, system: JUDGE_SYSTEM_V3 }),
    }),
    deep: Object.freeze({ version: DEEP_PROMPT_VERSION, system: DEEP_SYSTEM }),
    buildContext: (w, c, visibility) => buildPassContext(w, c, visibility),
    hardGate: (w, c) => networkHardGate(w, c),
  },
  explain: {
    facetPhrase: KIND_PHRASE,
    leadBits: (_w, c) => networkLeadBits(c),
    kindBits: (_w, c, me) => networkKindBits(c, me),
    safeFallback: NETWORK_SAFE_FALLBACK,
  },
  plans: Object.freeze({ lane: "social" as const, activities: NETWORK_ACTIVITIES }),
};
Object.freeze(networkPack.scoring);
Object.freeze(networkPack.selection);
Object.freeze(networkPack.consent);
Object.freeze(networkPack.attention);
Object.freeze(networkPack.judge);
Object.freeze(networkPack.explain);
Object.freeze(networkPack);
