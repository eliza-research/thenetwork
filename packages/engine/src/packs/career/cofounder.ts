import {
  boundedTagDeltaPm,
  buildTagIdfTable,
  canBeMatched,
  directedTagAffinityPm,
  isCareerDomain,
  projectTagsForLane,
  timeZoneOf,
  type City,
  type Intent,
  type MemberId,
  type StructuredTagRecord,
  type TagIdfTable,
} from "@thenetwork/core";
import { cofounderIntentEligible } from "../../../../core/src/generated/cofounderDispatch.ts";
import {
  cofounderFactsFit,
  cofounderIntentObjective,
  unstatedCofounderFacts,
  type CofounderCommitment,
  type CofounderFacts,
  type CofounderIdea,
  type CofounderImportance,
  type CofounderRisk,
  type CofounderRole,
  type CofounderStage,
} from "../../../../core/src/generated/cofounderIntent.ts";
import { laneLimits } from "../../../../core/src/generated/matchLane.ts";
import { standingFacetReadable } from "../../../../core/src/generated/memberStanding.ts";
import { pairValueScale } from "../../../../core/src/generated/pairValue.ts";
import { careerCofounderMayPair, careerCofounderMayProfile } from "../../../../core/src/generated/careerCofounder.ts";
import { standingIntentLive } from "../../../../core/src/standing-intent.ts";
import { memberReason } from "../../filters.ts";
import { pairCandidate } from "../../genkit.ts";
import type { EntityTags, MatchProfile, Membership } from "../../match/profile.ts";
import type { GeneratorSpec } from "../../pack.ts";
import type { Candidate } from "../../types.ts";
import { pairKey, type World } from "../../world.ts";
import { intentWant } from "../network/vectors.ts";
import { jobOf, workModeAllows } from "./profile.ts";
import { ianaUtcOffsetHours } from "./rules.ts";
import { isCareerFirewallBlockedTag } from "./schema.ts";
import { isAnyCareerSeatId } from "./seats.ts";

const ROLE: Readonly<Record<string, CofounderRole>> = Object.freeze({
  technical: "TechnicalCofounder",
  business: "CareerCofounder",
  product_design: "ProductDesignCofounder",
  product: "ProductDesignCofounder",
  design: "ProductDesignCofounder",
  gtm_ops: "GtmOpsCofounder",
  gtm: "GtmOpsCofounder",
  ops: "GtmOpsCofounder",
  generalist: "CareerCofounder",
  both: "BothRoles",
});

const COMMITMENT: Readonly<Record<string, CofounderCommitment>> = Object.freeze({
  full_time_now: "FullTimeNow",
  full_time: "FullTimeNow",
  part_time: "PartTimeNow",
  nights_and_weekends: "NightsAndWeekends",
  nights_weekends: "NightsAndWeekends",
  full_time_later: "FullTimeLater",
  exploring: "Exploring",
});

const COMMITMENT_TAG: Readonly<Record<CofounderCommitment, string>> = Object.freeze({
  FullTimeNow: "full_time_now",
  PartTimeNow: "part_time",
  NightsAndWeekends: "nights_and_weekends",
  FullTimeLater: "full_time_later",
  Exploring: "exploring",
  CommitmentUnstated: "",
});

const IDEA: Readonly<Record<string, CofounderIdea>> = Object.freeze({
  has_idea: "HasIdea",
  open: "OpenToIdea",
  either: "IdeaEither",
});

const STAGE: Readonly<Record<string, CofounderStage>> = Object.freeze({
  idea: "IdeaStage",
  prototype: "PrototypeStage",
  pre_seed: "PrototypeStage",
  launched: "LaunchedStage",
  seed: "LaunchedStage",
  revenue: "RevenueStage",
  post_seed: "RevenueStage",
});

const STAGE_INDEX: Readonly<Record<CofounderStage, number>> = Object.freeze({
  IdeaStage: 0,
  PrototypeStage: 1,
  LaunchedStage: 2,
  RevenueStage: 3,
  StageUnstated: -1,
});

const STAGE_TAG: Readonly<Record<CofounderStage, string>> = Object.freeze({
  IdeaStage: "idea",
  PrototypeStage: "prototype",
  LaunchedStage: "launched",
  RevenueStage: "revenue",
  StageUnstated: "",
});

const RISK: Readonly<Record<string, CofounderRisk>> = Object.freeze({
  bootstrapped: "BootstrappedRisk",
  venture_scale: "VentureScaleRisk",
  either: "EitherRisk",
});

const RISK_TAG: Readonly<Record<CofounderRisk, string>> = Object.freeze({
  BootstrappedRisk: "bootstrapped",
  VentureScaleRisk: "venture_scale",
  EitherRisk: "either",
  RiskUnstated: "",
});

const EMPTY_STRUCTURED_TAGS: readonly StructuredTagRecord[] = Object.freeze([]);
const ownGet = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

type CofounderEquityModel = "equal" | "majority_lead" | "minority_joiner" | "dynamic" | "advisory";

interface CofounderExtraSignals {
  readonly domains: ReadonlySet<string>;
  readonly domainAgnostic: boolean;
  readonly equity?: CofounderEquityModel;
  readonly skillBuckets: ReadonlySet<"technical" | "product_design" | "gtm_business">;
}

interface CofounderWorldCache {
  facts: Map<MemberId, CofounderFacts>;
  extras: Map<MemberId, CofounderExtraSignals>;
  intents: Map<MemberId, Intent | null>;
  structuredTags: Map<MemberId, readonly StructuredTagRecord[]>;
  idf?: TagIdfTable | null;
}

const cofounderWorldCaches = new WeakMap<World, CofounderWorldCache>();

function cofounderCacheOf(w: World): CofounderWorldCache {
  let cache = cofounderWorldCaches.get(w);
  if (!cache) {
    cache = { facts: new Map(), extras: new Map(), intents: new Map(), structuredTags: new Map() };
    cofounderWorldCaches.set(w, cache);
  }
  return cache;
}

const EQUITY_MODEL: Readonly<Record<string, CofounderEquityModel>> = {
  equal: "equal",
  equal_50_50: "equal",
  "50_50": "equal",
  majority_lead: "majority_lead",
  lead_founder_majority: "majority_lead",
  minority_joiner: "minority_joiner",
  technical_cofounder_15_35: "minority_joiner",
  dynamic: "dynamic",
  dynamic_vesting: "dynamic",
  advisory: "advisory",
  advisory_only: "advisory",
};

function cofounderExtrasOf(w: World, id: MemberId): CofounderExtraSignals {
  const canon = w.canonical(id);
  const cache = cofounderCacheOf(w);
  const existing = cache.extras.get(canon);
  if (existing) return existing;
  const tags = (w.get(canon)?.match ?? [])
    .filter(f => isCareerDomain(f.app ?? "career")
      && standingFacetReadable(f.scope, f.provenance, f.confirmedByMember === true, f.sensitive !== undefined, f.inferred === true))
    .flatMap(f => f.tags)
    .filter(t => !isCareerFirewallBlockedTag(t));
  const domains = new Set<string>();
  let domainAgnostic = false;
  let equity: CofounderEquityModel | undefined;
  const skillBuckets = new Set<"technical" | "product_design" | "gtm_business">();
  for (const raw of tags) {
    const t = raw.trim().toLowerCase();
    const domMatch = /^cofounder[_:]domain:(.+)$/.exec(t);
    if (domMatch?.[1]) {
      const dom = domMatch[1].trim();
      if (dom === "agnostic" || dom === "any") domainAgnostic = true;
      else domains.add(dom);
    }
    const eqMatch = /^cofounder[_:]equity:(.+)$/.exec(t);
    if (eqMatch?.[1] && Object.hasOwn(EQUITY_MODEL, eqMatch[1])) {
      equity = EQUITY_MODEL[eqMatch[1]];
    }
    if (/(?:^|[:_])(technical|engineer|engineering|backend|frontend|ml|ai|systems|fullstack|dev|cto)(?:$|[:_])/.test(t)) {
      skillBuckets.add("technical");
    }
    if (/(?:^|[:_])(design|product|ux|ui|cpo)(?:$|[:_])/.test(t)) {
      skillBuckets.add("product_design");
    }
    if (/(?:^|[:_])(business|gtm|sales|growth|marketing|fundraising|ops|operations|ceo|coo)(?:$|[:_])/.test(t)) {
      skillBuckets.add("gtm_business");
    }
  }
  const facts = careerCofounderFactsOf(w, canon);
  if (facts.role === "TechnicalCofounder" || facts.role === "BothRoles") skillBuckets.add("technical");
  if (facts.role === "ProductDesignCofounder") skillBuckets.add("product_design");
  if (facts.role === "CareerCofounder" || facts.role === "GtmOpsCofounder" || facts.role === "BothRoles") skillBuckets.add("gtm_business");
  const result: CofounderExtraSignals = { domains, domainAgnostic, equity, skillBuckets };
  cache.extras.set(canon, result);
  return result;
}

function cofounderDomainsCompatible(ea: CofounderExtraSignals, eb: CofounderExtraSignals): boolean {
  if (ea.domains.size === 0 || eb.domains.size === 0 || ea.domainAgnostic || eb.domainAgnostic) return true;
  for (const d of ea.domains) if (eb.domains.has(d)) return true;
  return false;
}

function cofounderEquityCompatible(ea: CofounderExtraSignals, eb: CofounderExtraSignals): boolean {
  if (!ea.equity || !eb.equity) return true;
  if (ea.equity === "majority_lead" && eb.equity === "majority_lead") return false;
  if (ea.equity === "minority_joiner" && eb.equity === "minority_joiner") return false;
  if ((ea.equity === "equal" && eb.equity === "advisory") || (ea.equity === "advisory" && eb.equity === "equal")) return false;
  if ((ea.equity === "equal" && eb.equity === "majority_lead") || (ea.equity === "majority_lead" && eb.equity === "equal")) return false;
  if ((ea.equity === "equal" && eb.equity === "minority_joiner") || (ea.equity === "minority_joiner" && eb.equity === "equal")) return false;
  return true;
}

function cofounderEquityBonus(ea: CofounderExtraSignals, eb: CofounderExtraSignals): number {
  if (!ea.equity || !eb.equity) return 0;
  if (ea.equity === "equal" && eb.equity === "equal") return 80;
  if ((ea.equity === "majority_lead" && eb.equity === "minority_joiner")
    || (ea.equity === "minority_joiner" && eb.equity === "majority_lead")) return 80;
  if (ea.equity === "dynamic" || eb.equity === "dynamic") return 50;
  return 0;
}

function cofounderSkillComplementarityBonus(ea: CofounderExtraSignals, eb: CofounderExtraSignals): number {
  if (ea.skillBuckets.size === 0 || eb.skillBuckets.size === 0) return 0;
  const union = new Set([...ea.skillBuckets, ...eb.skillBuckets]);
  let overlap = 0;
  for (const b of ea.skillBuckets) if (eb.skillBuckets.has(b)) overlap++;
  if (union.size >= 2 && overlap < union.size) return 70;
  return 0;
}

export function careerCofounderFactsOf(w: World, id: MemberId): CofounderFacts {
  const canon = w.canonical(id);
  const cache = cofounderCacheOf(w);
  const existing = cache.facts.get(canon);
  if (existing !== undefined) return existing;
  const tags = (w.get(canon)?.match ?? [])
    .filter(f => isCareerDomain(f.app ?? "career")
      && standingFacetReadable(f.scope, f.provenance, f.confirmedByMember === true, f.sensitive !== undefined, f.inferred === true))
    .flatMap(f => f.tags)
    .filter(t => !isCareerFirewallBlockedTag(t));
  const value = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length) ?? "";
  const importance = (field: string): CofounderImportance =>
    tags.includes(`cofounder:must:${field}`) ? "MustHave" : tags.includes(`cofounder:prefer:${field}`) ? "Preference" : "DoNotMind";
  const remoteVal = value("cofounder:remote:");
  const facts: CofounderFacts = Object.freeze({
    ...unstatedCofounderFacts,
    role: ownGet(ROLE, value("cofounder:role:")) ?? "RoleUnstated",
    roleImportance: importance("role"),
    commitment: ownGet(COMMITMENT, value("cofounder:commitment:")) ?? "CommitmentUnstated",
    commitmentImportance: importance("commitment"),
    idea: ownGet(IDEA, value("cofounder:idea:")) ?? "IdeaUnstated",
    ideaImportance: importance("idea"),
    stage: ownGet(STAGE, value("cofounder:stage:")) ?? "StageUnstated",
    stageImportance: importance("stage"),
    risk: ownGet(RISK, value("cofounder:risk:")) ?? "RiskUnstated",
    riskImportance: importance("risk"),
    remoteOk: remoteVal === "ok" || remoteVal === "yes" || tags.includes("cofounder:remote_ok"),
  });
  cache.facts.set(canon, facts);
  return facts;
}

function careerCofounderFactTags(f: CofounderFacts): Pick<EntityTags, "offers" | "seeks"> {
  const offers: string[] = [];
  const seeks: string[] = [];
  const rated = (i: CofounderImportance) => i !== "DoNotMind";

  if (f.role === "TechnicalCofounder" || f.role === "BothRoles") offers.push("cofounder_role:technical");
  if (f.role === "CareerCofounder" || f.role === "BothRoles") offers.push("cofounder_role:business");
  if (f.role === "ProductDesignCofounder" || f.role === "BothRoles") offers.push("cofounder_role:product_design");
  if (f.role === "GtmOpsCofounder" || f.role === "BothRoles") offers.push("cofounder_role:gtm_ops");

  if (f.commitment !== "CommitmentUnstated") offers.push(`cofounder_commitment:${COMMITMENT_TAG[f.commitment]}`);
  if (f.idea === "HasIdea" || f.idea === "IdeaEither") offers.push("cofounder_idea:has_idea");
  if (f.idea === "OpenToIdea" || f.idea === "IdeaEither") offers.push("cofounder_idea:open");
  if (f.stage !== "StageUnstated") offers.push(`cofounder_stage:${STAGE_TAG[f.stage]}`);
  if (f.risk !== "RiskUnstated") offers.push(`cofounder_risk:${RISK_TAG[f.risk]}`);

  if (rated(f.roleImportance)) {
    if (f.role === "TechnicalCofounder") seeks.push("cofounder_role:business", "cofounder_role:product_design", "cofounder_role:gtm_ops");
    else if (f.role === "CareerCofounder" || f.role === "GtmOpsCofounder") seeks.push("cofounder_role:technical", "cofounder_role:product_design");
    else if (f.role === "ProductDesignCofounder") seeks.push("cofounder_role:technical", "cofounder_role:gtm_ops", "cofounder_role:business");
  }
  if (rated(f.commitmentImportance) && f.commitment !== "CommitmentUnstated") seeks.push(`cofounder_commitment:${COMMITMENT_TAG[f.commitment]}`);
  if (rated(f.ideaImportance) && f.idea === "HasIdea") seeks.push("cofounder_idea:open");
  if (rated(f.ideaImportance) && f.idea === "OpenToIdea") seeks.push("cofounder_idea:has_idea");
  if (rated(f.stageImportance) && f.stage !== "StageUnstated") seeks.push(`cofounder_stage:${STAGE_TAG[f.stage]}`);
  if (rated(f.riskImportance) && f.risk !== "RiskUnstated" && f.risk !== "EitherRisk") seeks.push(`cofounder_risk:${RISK_TAG[f.risk]}`);

  return { offers, seeks };
}

export function careerCofounderIntentOf(w: World, id: MemberId): Intent | undefined {
  const canon = w.canonical(id);
  const cache = cofounderCacheOf(w);
  const existing = cache.intents.get(canon);
  if (existing !== undefined) return existing ?? undefined;
  const member = w.get(canon);
  if (!member) { cache.intents.set(canon, null); return undefined; }
  if (!workModeAllows(w, canon, "cofounderOpen")) { cache.intents.set(canon, null); return undefined; }
  const { m } = member;
  const intent = member.intents.find(i => i.objective === cofounderIntentObjective
    && cofounderIntentEligible(isCareerDomain(i.app ?? "") ? "career" : (i.app ?? ""), "career", i.category, i.details ?? "", standingIntentLive(i, w.now)));
  if (!intent) { cache.intents.set(canon, null); return undefined; }
  const contactOpen = !m.prefs.onlyWhenAsked && m.unansweredProactive < 2;
  const eligible = careerCofounderMayProfile(m.apps?.some(isCareerDomain) === true, isAnyCareerSeatId(canon) || !!jobOf(w, canon), true,
    m.prefs.categoriesOptIn.includes("professional"), m.prefs.formats.includes("one_to_one"), contactOpen, !member.inOpenOpportunity) ? intent : null;
  cache.intents.set(canon, eligible);
  return eligible ?? undefined;
}

export function careerCofounderMarkets(w: World, id: MemberId): City[] {
  const canon = w.canonical(id);
  const member = w.get(canon);
  if (!member) return [];
  const facts = careerCofounderFactsOf(w, canon);
  if (facts.remoteOk) return [...w.cfg.cities];
  return w.cfg.cities.includes(member.m.homeCity) ? [member.m.homeCity] : [];
}

export function careerCofounderMembership(w: World, id: MemberId): Membership | undefined {
  const canon = w.canonical(id);
  const member = w.get(canon);
  if (!member || !w.cfg.cities.includes(member.m.homeCity) || memberReason(w, canon, {
    lane: "Cofounder", category: "professional", role: "peer", format: "one_to_one", timeSensitive: false,
  }) !== null) return undefined;
  const recent = Number.isFinite(member.recentProactive) ? Math.max(0, member.recentProactive) : 0;
  const capacity = Math.max(0, laneLimits("Cofounder").weeklyCapacity - recent);
  return { id: `${canon}/Cofounder/Peer`, lane: "Cofounder", side: "Peer", market: member.m.homeCity, capacity };
}

export function careerCofounderMemberships(w: World, id: MemberId): Membership[] {
  const canon = w.canonical(id);
  const home = careerCofounderMembership(w, canon);
  if (!home) return [];
  const facts = careerCofounderFactsOf(w, canon);
  if (!facts.remoteOk) return [home];
  const out: Membership[] = [home];
  for (const market of w.cfg.cities) {
    if (market === home.market) continue;
    out.push({ id: `${canon}/Cofounder/Peer@${market}`, lane: "Cofounder", side: "Peer", market, capacity: home.capacity });
  }
  return out;
}

export function careerCofounderPair(w: World, a: MemberId, b: MemberId): boolean {
  const ca = w.canonical(a);
  const cb = w.canonical(b);
  if (ca === cb) return false;
  const fa = careerCofounderFactsOf(w, ca);
  const fb = careerCofounderFactsOf(w, cb);
  const ea = cofounderExtrasOf(w, ca);
  const eb = cofounderExtrasOf(w, cb);
  return careerCofounderMayPair(
    !!careerCofounderIntentOf(w, ca),
    !!careerCofounderIntentOf(w, cb),
    w.get(ca)?.m.homeCity === w.get(cb)?.m.homeCity,
    fa.remoteOk,
    fb.remoteOk,
  ) && cofounderFactsFit(fa, fb) && cofounderDomainsCompatible(ea, eb) && cofounderEquityCompatible(ea, eb);
}

export function careerCofounderTags(w: World, id: MemberId): EntityTags {
  const canon = w.canonical(id);
  const intent = careerCofounderIntentOf(w, canon);
  const member = w.get(canon);
  if (!intent || !member) return { offers: [], seeks: [], interests: [] };
  const want = intentWant(w, intent);
  const extras = cofounderExtrasOf(w, canon);
  const hasExplicitDomains = extras.domains.size > 0;
  const facts = careerCofounderFactTags(careerCofounderFactsOf(w, canon));
  const isMetaFactTag = (t: string) =>
    t.startsWith("cofounder_commitment:") || t.startsWith("cofounder_stage:") || t.startsWith("cofounder_risk:");
  const offers: string[] = hasExplicitDomains ? facts.offers.filter(t => !isMetaFactTag(t)) : [...facts.offers];
  const seeks = [
    ...want.seeks.filter(t => !want.pools.includes(t)),
    ...(hasExplicitDomains ? facts.seeks.filter(t => !isMetaFactTag(t)) : facts.seeks),
  ];
  const interests = [...want.interests];
  for (const dom of extras.domains) interests.push(`cofounder_domain:${dom}`);
  for (const f of member.match) {
    if (!isCareerDomain(f.app ?? "") || f.tags.some(t => {
      const low = t.toLowerCase();
      return low.startsWith("career:") || isCareerFirewallBlockedTag(low);
    })) continue;
    if (!standingFacetReadable(f.scope, f.provenance, f.confirmedByMember === true, f.sensitive !== undefined, f.inferred === true)) continue;
    const tags = f.tags.filter(t => !t.includes(":"));
    if (f.kind === "skill" || f.kind === "offer" || f.kind === "resource") offers.push(...tags);
    if (f.kind === "desire") seeks.push(...tags);
    if (f.kind === "interest") interests.push(...tags);
  }
  return { offers, seeks, interests };
}

export function cofounderStructuredTagsFor(w: World, id: MemberId): readonly StructuredTagRecord[] {
  const map = w.input.entityTags;
  if (!map || typeof map !== "object") return EMPTY_STRUCTURED_TAGS;
  const canon = w.canonical(id);
  const cache = cofounderCacheOf(w);
  const existing = cache.structuredTags.get(canon);
  if (existing !== undefined) return existing;
  const raw = Object.hasOwn(map, canon) ? map[canon] : undefined;
  if (!Array.isArray(raw) || raw.length === 0) { cache.structuredTags.set(canon, EMPTY_STRUCTURED_TAGS); return EMPTY_STRUCTURED_TAGS; }
  const member = w.get(canon)?.m;
  const minor = !member || !canBeMatched(member.age);
  const projected = projectTagsForLane(raw, "Cofounder", minor, false);
  cache.structuredTags.set(canon, projected);
  return projected;
}

function cofounderIdfOf(w: World): TagIdfTable | undefined {
  const cache = cofounderCacheOf(w);
  if (cache.idf !== undefined) return cache.idf ?? undefined;
  const map = w.input.entityTags;
  if (!map || typeof map !== "object") { cache.idf = null; return undefined; }
  const lists = w.ids
    .map(id => (Object.hasOwn(map, id) ? map[id] : undefined))
    .filter((xs): xs is readonly StructuredTagRecord[] => Array.isArray(xs) && xs.length > 0);
  if (!lists.length) { cache.idf = null; return undefined; }
  const table = buildTagIdfTable(lists, "Cofounder");
  cache.idf = table;
  return table;
}

function complementaryCofounderSkillsOrRoles(fa: CofounderFacts, fb: CofounderFacts, a: MatchProfile, b: MatchProfile): boolean {
  if (fa.role !== "RoleUnstated" && fb.role !== "RoleUnstated") {
    if (fa.role === "BothRoles" || fb.role === "BothRoles" || fa.role !== fb.role) return true;
  }
  if (a.offers.length > 0 && b.offers.length > 0) {
    const aHasDistinct = a.offers.some(s => !b.offers.includes(s));
    const bHasDistinct = b.offers.some(s => !a.offers.includes(s));
    if (aHasDistinct || bHasDistinct) return true;
  }
  return false;
}

export function cofounderBasePackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  if (w.canonical(a.memberId) === w.canonical(b.memberId)) return 0;
  const fa = careerCofounderFactsOf(w, a.memberId);
  const fb = careerCofounderFactsOf(w, b.memberId);
  const ea = cofounderExtrasOf(w, a.memberId);
  const eb = cofounderExtrasOf(w, b.memberId);
  if (!cofounderDomainsCompatible(ea, eb) || !cofounderEquityCompatible(ea, eb)) return 0;
  let score = 0;

  if (fa.stage !== "StageUnstated" && fb.stage !== "StageUnstated") {
    const gap = Math.abs(STAGE_INDEX[fa.stage] - STAGE_INDEX[fb.stage]);
    if (gap === 0) score += 350;
    else if (gap === 1) score += 180;
  }

  if (fa.commitment !== "CommitmentUnstated" && fb.commitment !== "CommitmentUnstated") {
    if (fa.commitment === fb.commitment) score += 300;
    else if ((fa.commitment === "PartTimeNow" && fb.commitment === "NightsAndWeekends")
      || (fa.commitment === "NightsAndWeekends" && fb.commitment === "PartTimeNow")) score += 200;
  }

  if (fa.risk !== "RiskUnstated" && fb.risk !== "RiskUnstated") {
    if (fa.risk === fb.risk) score += 200;
    else if (fa.risk === "EitherRisk" || fb.risk === "EitherRisk") score += 150;
  }

  const roleBonus = complementaryCofounderSkillsOrRoles(fa, fb, a, b) ? 180 : 0;

  if (fa.remoteOk || fb.remoteOk) {
    const cityA = w.get(a.memberId)?.m.homeCity;
    const cityB = w.get(b.memberId)?.m.homeCity;
    if (cityA && cityB && cityA === cityB) {
      score += 70;
    } else if (cityA && cityB) {
      const tzA = w.cfg.timezones[cityA] ?? timeZoneOf(cityA);
      const tzB = w.cfg.timezones[cityB] ?? timeZoneOf(cityB);
      const offA = ianaUtcOffsetHours(tzA);
      const offB = ianaUtcOffsetHours(tzB);
      if (offA !== undefined && offB !== undefined) {
        const diff = Math.abs(offA - offB);
        if (diff === 0) score += 50;
        else if (diff <= 3) score += 30;
        else score = Math.max(0, score - Math.min(120, Math.round((diff - 3) * 30)));
      }
    }
  }

  score += cofounderEquityBonus(ea, eb);
  const skillBonus = cofounderSkillComplementarityBonus(ea, eb);
  score += Math.max(roleBonus, skillBonus);

  if (score <= 0) return 0;
  return Math.min(920, score);
}

export function cofounderMaxBasePackCap(w: World, a: MatchProfile, partnerRemoteOk: boolean): number {
  const fa = careerCofounderFactsOf(w, a.memberId);
  const ea = cofounderExtrasOf(w, a.memberId);
  let cap = 0;
  if (fa.stage !== "StageUnstated") cap += 350;
  if (fa.commitment !== "CommitmentUnstated") cap += 300;
  if (fa.risk !== "RiskUnstated") cap += 200;
  const roleCap = fa.role !== "RoleUnstated" || a.offers.length > 0 ? 180 : 0;
  const skillCap = ea.skillBuckets.size > 0 ? 70 : 0;
  cap += Math.max(roleCap, skillCap);
  if (fa.remoteOk || partnerRemoteOk) cap += 70;
  if (ea.equity) cap += 80;
  return Math.min(920, cap);
}

export function cofounderPackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  if (w.canonical(a.memberId) === w.canonical(b.memberId)) return 0;
  const base = cofounderBasePackValue(w, a, b);
  if (!w.input.entityTags) return Math.min(pairValueScale, base);
  const tagsA = cofounderStructuredTagsFor(w, a.memberId);
  const tagsB = cofounderStructuredTagsFor(w, b.memberId);
  if (tagsA.length === 0 || tagsB.length === 0) return Math.min(pairValueScale, base);
  const aff = directedTagAffinityPm(tagsA, tagsB, cofounderIdfOf(w), "Cofounder");
  return Math.max(0, Math.min(pairValueScale, base + boundedTagDeltaPm(aff, "Cofounder")));
}

export function cofounderPackBound(w: World, a: MatchProfile, b: MatchProfile): number {
  if (w.canonical(a.memberId) === w.canonical(b.memberId)) return 0;
  const base = cofounderBasePackValue(w, a, b);
  const bothStructured = (a.packClass !== undefined && b.packClass !== undefined)
    ? ((a.packClass & 1) !== 0 && (b.packClass & 1) !== 0)
    : (cofounderStructuredTagsFor(w, a.memberId).length > 0 && cofounderStructuredTagsFor(w, b.memberId).length > 0);
  return Math.max(0, Math.min(pairValueScale, base + (bothStructured ? 80 : 0)));
}





const rawCareerCofounderGenerator: GeneratorSpec = {
  name: "career_cofounder",
  run({ w }) {
    const bestByPair = new Map<string, { a: MatchProfile; b: MatchProfile; value: number; sameHome: boolean }>();
    for (const edge of w.match.edges("Cofounder")) {
      if (!Number.isFinite(edge.value)) continue;
      const a = w.match.profile(edge.a), b = w.match.profile(edge.b);
      if (!a || !b || w.canonical(a.memberId) === w.canonical(b.memberId)) continue;
      const key = pairKey(w.canonical(a.memberId), w.canonical(b.memberId));
      const sameHome = w.get(w.canonical(a.memberId))?.m.homeCity === w.get(w.canonical(b.memberId))?.m.homeCity;
      const cur = bestByPair.get(key);
      if (!cur || edge.value > cur.value || (edge.value === cur.value && sameHome && !cur.sameHome)) {
        bestByPair.set(key, { a, b, value: edge.value, sameHome });
      }
    }
    const out: Candidate[] = [];
    for (const { a, b, value } of bestByPair.values()) {
      const first = careerCofounderIntentOf(w, a.memberId), second = careerCofounderIntentOf(w, b.memberId);
      if (!first || !second) continue;
      out.push(pairCandidate(w, a, b, value, {
        kind: "intro", generator: "career_cofounder", category: "professional", format: "one_to_one",
        roles: { [a.memberId]: "peer", [b.memberId]: "peer" }, objective: "Meet a potential cofounder",
        anchor: { type: "intent", id: first.id }, cofounderIntents: { [a.memberId]: first.id, [b.memberId]: second.id },
        evidence: {}, channels: new Set(["match"]),
      }));
    }
    return out;
  },
};
export const careerCofounderGenerator: GeneratorSpec = Object.freeze(rawCareerCofounderGenerator);
