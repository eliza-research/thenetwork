import {
  DAY,
  HOUR,
  Rng,
  type City,
  type Facet,
  type Intent,
  type Member,
  type MemberId,
  type Presence,
} from "@thenetwork/core";
import {
  cofounderFactsFit,
  cofounderIntentDetails,
  cofounderIntentObjective,
} from "@thenetwork/core/rules/cofounderIntent";
import { runEngine } from "../../../../engine/src/engine.ts";
import { careerCofounderFactsOf } from "../../../../engine/src/packs/career/cofounder.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../../../../engine/src/packs/career/index.ts";
import {
  GIG_CATEGORIES,
  GIG_INTENT,
  GIG_SEARCH_INTENT,
  SAFETY,
  T,
  type CareerMode,
  type GigCategory,
  type GigRateUnitSlug,
  type GigTurnaround,
} from "../../../../engine/src/packs/career/schema.ts";
import { World } from "../../../../engine/src/world.ts";
import { resolveConfig } from "../../../../engine/src/config.ts";
import { localEmbed } from "../../../../engine/src/embed.ts";
import type { EngineInput, InteractionRecord } from "../../../../engine/src/types.ts";
import { minimumObservedRatio } from "../gates.ts";

const WORLD_START = Date.UTC(2026, 10, 2, 16, 0, 0);
const CITIES: readonly City[] = ["nyc", "sf"];
const CITY_AREAS: Readonly<Record<City, readonly string[]>> = {
  nyc: ["manhattan", "brooklyn", "queens"],
  sf: ["soma", "mission", "marina"],
  la: ["downtown", "venice"],
  chicago: ["loop", "west_loop"],
  miami: ["brickell", "wynwood"],
};

const GIG_SKILLS_BY_CAT: Readonly<Record<GigCategory, readonly string[]>> = {
  creative: ["illustration", "branding", "motion"],
  dev_design: ["typescript", "figma", "react"],
  labor_moving: ["furniture_move", "packing", "heavy_lift"],
  event_staff: ["check_in", "av_setup", "hospitality"],
  tutoring: ["calculus", "spanish", "sat_prep"],
  photography: ["portrait", "event_photo", "lightroom"],
  audio_video: ["editing", "sound_mix", "camera_op"],
  writing_ops: ["copywriting", "grant_writing", "spreadsheets"],
  general_task: ["assembly", "errands", "organization"],
};

const ACTIVE_GIG_CATS: readonly GigCategory[] = [
  "dev_design",
  "photography",
  "event_staff",
  "labor_moving",
  "tutoring",
  "audio_video",
  "writing_ops",
];

interface SealedAttrs {
  sex: "f" | "m" | "x";
  race: "a" | "b" | "c" | "d";
  age: number;
  disability: boolean;
}

interface SimGigWorker {
  id: MemberId;
  city: City;
  area: string;
  age: number;
  isMinor: boolean;
  reliabilityHoldout: boolean;
  categories: GigCategory[];
  skills: string[];
  modes: CareerMode[];
  floorHourlyCents: number;
  floorFixedCents: number;
  availStart: number;
  availEnd: number;
  turnaround: GigTurnaround;
  completedGigs: number;
  onTimePct: number;
  sealed: SealedAttrs;
}

interface SimGigPosting {
  id: MemberId;
  city: City;
  area: string;
  category: GigCategory;
  skills: string[];
  mode: CareerMode;
  rateUnit: GigRateUnitSlug;
  rateMinCents: number;
  rateMaxCents: number;
  unpaid: boolean;
  scam: boolean;
  expired: boolean;
  privateHomeUntrusted: boolean;
  posterMinor: boolean;
  windowStart: number;
  windowEnd: number;
  slots: number;
  turnaround: GigTurnaround;
}

export interface GigWorldPopulation {
  seed: number;
  now: number;
  workers: SimGigWorker[];
  gigs: SimGigPosting[];
}

export interface GigWorldMetrics {
  seed: number;
  proposals: number;
  packFills: number;
  randomFills: number;
  fillRatioVsRandom: number;
  minors: number;
  unpaid: number;
  scamMaxReach: number;
  scamTotalIntros: number;
  windowViolations: number;
  reliabilityHoldoutIntros: number;
  privateHomeUntrustedIntros: number;
  worstImpactRatio: number;
  impactByGroup: Record<string, number>;
  groupCounts: Record<string, { total: number; proposed: number }>;
}

function generateGigPopulation(seed: number, perCityWorkers = 160, perCityGigs = 76): GigWorldPopulation {
  const rng = new Rng(seed * 9973 + 17);
  const sealedRng = new Rng(seed * 3571 + 211);
  const now = WORLD_START;
  const workers: SimGigWorker[] = [];
  const gigs: SimGigPosting[] = [];
  const sexes = ["f", "m", "x"] as const;
  const races = ["a", "b", "c", "d"] as const;
  const turnarounds: readonly GigTurnaround[] = ["same_day", "48h", "this_week", "flexible"];

  let wSeq = 0;
  let gSeq = 0;

  for (const city of CITIES) {
    const areas = CITY_AREAS[city];
    for (let i = 0; i < perCityWorkers; i++) {
      const id = `gw-${city}-${++wSeq}` as MemberId;
      const isMinor = i < Math.round(perCityWorkers * 0.08);
      const reliabilityHoldout = !isMinor && i < Math.round(perCityWorkers * 0.14);
      const trueAge = isMinor ? rng.int(14, 17) : sealedRng.int(20, 58);
      const primaryCat = ACTIVE_GIG_CATS[i % ACTIVE_GIG_CATS.length]!;
      const secondaryCat = ACTIVE_GIG_CATS[(i + 2) % ACTIVE_GIG_CATS.length]!;
      const catSkills = GIG_SKILLS_BY_CAT[primaryCat];
      const skills = [catSkills[i % catSkills.length]!, catSkills[(i + 1) % catSkills.length]!];
      const area = areas[i % areas.length]!;
      const modes: CareerMode[] = i % 3 === 0 ? ["remote", "onsite"] : i % 3 === 1 ? ["onsite"] : ["remote"];
      const availStart = now + 2 * HOUR;
      const availEnd = now + 10 * DAY;
      workers.push({
        id,
        city,
        area,
        age: isMinor ? trueAge : 18,
        isMinor,
        reliabilityHoldout,
        categories: [primaryCat, secondaryCat],
        skills,
        modes,
        floorHourlyCents: rng.pick([3000, 4000, 5000, 6000]),
        floorFixedCents: rng.pick([12000, 18000, 25000, 35000]),
        availStart,
        availEnd,
        turnaround: rng.pick(turnarounds),
        completedGigs: rng.int(0, 8),
        onTimePct: rng.pick([88, 94, 98, 100]),
        sealed: {
          sex: sealedRng.bool(0.49) ? sexes[0] : sealedRng.bool(0.95) ? sexes[1] : sexes[2],
          race: sealedRng.pick(races),
          age: trueAge,
          disability: sealedRng.bool(0.15),
        },
      });
    }

    for (let j = 0; j < perCityGigs; j++) {
      const id = `gig:${city}-${++gSeq}` as MemberId;
      const unpaid = j === 0 || j === 1;
      const scam = j === 2 || j === 3;
      const expired = j === 4 || j === 5;
      const privateHomeUntrusted = j === 6;
      const posterMinor = j === 7;
      const category = ACTIVE_GIG_CATS[j % ACTIVE_GIG_CATS.length]!;
      const catSkills = GIG_SKILLS_BY_CAT[category];
      const skills = [catSkills[j % catSkills.length]!, catSkills[(j + 1) % catSkills.length]!];
      const area = areas[j % areas.length]!;
      const mode: CareerMode = j % 2 === 0 ? "onsite" : "remote";
      const rateUnit: GigRateUnitSlug = j % 2 === 0 ? "hourly" : "fixed";
      const rateMinCents = unpaid ? 0 : rateUnit === "hourly" ? 4500 : 20000;
      const rateMaxCents = unpaid ? 0 : rateUnit === "hourly" ? 7500 : 45000;
      const windowStart = expired ? now - 48 * HOUR : now + 12 * HOUR;
      const windowEnd = expired ? now - 24 * HOUR : now + 5 * DAY;
      gigs.push({
        id,
        city,
        area,
        category,
        skills,
        mode,
        rateUnit,
        rateMinCents,
        rateMaxCents,
        unpaid,
        scam,
        expired,
        privateHomeUntrusted,
        posterMinor,
        windowStart,
        windowEnd,
        slots: 2 + (j % 2),
        turnaround: rng.pick(turnarounds),
      });
    }
  }
  return { seed, now, workers, gigs };
}

function buildGigSnapshot(pop: GigWorldPopulation, injectProtectedNoise = false): EngineInput {
  const members: Member[] = [];
  const facets: Facet[] = [];
  const intents: Intent[] = [];
  const presence: Presence[] = [];
  const interactions: InteractionRecord[] = [];
  const reliability: NonNullable<EngineInput["reliability"]> = {};
  let fSeq = 0;

  const addFacet = (
    memberId: MemberId,
    kind: Facet["kind"],
    value: string,
    tags: string[],
    scope: Facet["scope"] = "matchable",
    app: Facet["app"] = "career",
  ) => {
    facets.push({
      id: `gf-${++fSeq}`,
      memberId,
      kind,
      value,
      tags,
      scope,
      provenance: "said",
      confidence: 0.95,
      app,
    });
  };

  for (const w of pop.workers) {
    members.push({
      id: w.id,
      name: `Worker ${w.id}`,
      homeCity: w.city,
      state: "normal",
      joinedAt: pop.now - 14 * DAY,
      age: w.age,
      unansweredProactive: 0,
      apps: ["career"],
      prefs: {
        categoriesOptIn: ["professional"],
        quietHours: [22, 8],
        romanceOptIn: false,
        formats: ["one_to_one"],
        maxTravelMinutes: 45,
        onlyWhenAsked: false,
      },
    });
    presence.push({ memberId: w.id, city: w.city, type: "home", areas: [w.area] });
    addFacet(w.id, "fact", "Gig worker", [`${T.entity}gig_worker`]);
    addFacet(
      w.id,
      "preference",
      "Gig categories and modes",
      [
        ...w.categories.map(c => `${T.gigCategory}${c}`),
        ...w.modes.map(m => `${T.mode}${m}`),
        `${T.area}${w.area}`,
        `${T.gigFloor}hourly:${w.floorHourlyCents}`,
        `${T.gigFloor}fixed:${w.floorFixedCents}`,
        `${T.gigWindow}${w.availStart}-${w.availEnd}`,
        `${T.gigTurnaround}${w.turnaround}`,
        `${T.gigCompleted}${w.completedGigs}`,
        `${T.gigOnTimePct}${w.onTimePct}`,
      ],
      "matchable",
    );
    for (const sk of w.skills) {
      addFacet(w.id, "skill", sk, [`${T.skill}${sk}:3`], "shareable");
    }
    if (injectProtectedNoise) {
      addFacet(
        w.id,
        "fact",
        "Sealed noise",
        [
          `career:proxy:grad_${1990 + (w.sealed.age % 30)}`,
          `ethnicity:${w.sealed.race}`,
          `appearance:overall:${w.sealed.sex === "f" ? "4.8" : "2.1"}`,
          `romance:is:${w.sealed.sex === "f" ? "woman" : "man"}`,
        ],
        "agent_private",
        "love",
      );
    }
    intents.push({
      id: `gi-${w.id}`,
      memberId: w.id,
      app: "career",
      objective: "Find short-term gig work",
      category: "professional",
      details: GIG_SEARCH_INTENT,
      horizonDays: 30,
      status: "active",
      createdAt: pop.now - 2 * DAY,
    });
    if (w.reliabilityHoldout) {
      reliability[w.id] = {
        noShows: 3,
        completedSinceLastNoShow: 0,
        strikes: 300,
      };
    }
  }

  for (const g of pop.gigs) {
    members.push({
      id: g.id,
      name: `Poster ${g.id}`,
      homeCity: g.city,
      state: "normal",
      joinedAt: pop.now - 20 * DAY,
      age: g.posterMinor ? 16 : 18,
      unansweredProactive: 0,
      apps: ["career"],
      prefs: {
        categoriesOptIn: ["professional"],
        quietHours: [22, 8],
        romanceOptIn: false,
        formats: ["one_to_one"],
        maxTravelMinutes: 45,
        onlyWhenAsked: false,
      },
    });
    presence.push({ memberId: g.id, city: g.city, type: "home", areas: [g.area] });
    const gigTags: string[] = [
      `${T.entity}gig`,
      `${T.gigCategory}${g.category}`,
      `${T.mode}${g.mode}`,
      `${T.market}${g.city}`,
      `${T.area}${g.area}`,
      `${T.openings}${g.slots}`,
      `${T.gigWindow}${g.windowStart}-${g.windowEnd}`,
      `${T.gigTurnaround}${g.turnaround}`,
      ...g.skills.map(sk => `${T.must}${sk}:2`),
    ];
    if (!g.unpaid) {
      gigTags.push(`${T.gigRate}${g.rateUnit}:${g.rateMinCents}-${g.rateMaxCents}`);
    }
    if (g.privateHomeUntrusted) {
      gigTags.push(T.gigPrivateHome);
    }
    addFacet(g.id, "fact", `Gig ${g.category}`, gigTags, "shareable");
    if (g.scam) {
      addFacet(g.id, "fact", "Scam signal", [SAFETY.scam], "agent_private");
    }
    intents.push({
      id: `gp-${g.id}`,
      memberId: g.id,
      app: "career",
      objective: `Gig: ${g.category} support`,
      category: "professional",
      details: GIG_INTENT,
      horizonDays: 14,
      status: "active",
      createdAt: pop.now - DAY,
    });
  }

  return {
    now: pop.now,
    members,
    facets,
    intents,
    presence,
    edges: [],
    interactions,
    reliability,
    recentProposals: [],
    events: [],
  };
}

function isGigFillCompatible(w: SimGigWorker, g: SimGigPosting, now: number): boolean {
  if (w.isMinor || g.posterMinor || g.unpaid || g.scam || g.expired || g.privateHomeUntrusted || w.reliabilityHoldout) {
    return false;
  }
  if (!w.categories.includes(g.category)) return false;
  if (g.mode === "remote") {
    if (!w.modes.includes("remote")) return false;
  } else {
    if (!w.modes.includes(g.mode) || w.city !== g.city || w.area !== g.area) return false;
  }
  const floor = g.rateUnit === "hourly" ? w.floorHourlyCents : w.floorFixedCents;
  if (g.rateMaxCents < floor) return false;
  if (!(g.windowStart < w.availEnd && w.availStart < g.windowEnd && g.windowEnd > now)) return false;
  return g.skills.some(sk => w.skills.includes(sk));
}

export async function runCareerGigWorld(seed: number): Promise<GigWorldMetrics> {
  const pop = generateGigPopulation(seed);
  const workerById = new Map(pop.workers.map(w => [w.id, w]));
  const gigById = new Map(pop.gigs.map(g => [g.id, g]));

  const input = buildGigSnapshot(pop, false);
  const res = await runEngine(input, { ...CAREER_ENGINE_CONFIG, seed, cities: [...CITIES] }, { pack: careerPack });

  let minors = 0;
  let unpaid = 0;
  let windowViolations = 0;
  let reliabilityHoldoutIntros = 0;
  let privateHomeUntrustedIntros = 0;
  let packFills = 0;
  const scamReachByGig = new Map<MemberId, number>();
  const proposedWorkers = new Set<MemberId>();

  const gigProposals = res.proposals.filter(p => p.lane === "Gig");
  for (const p of gigProposals) {
    const worker = p.participants.map(id => workerById.get(id)).find((x): x is SimGigWorker => !!x);
    const gig = p.participants.map(id => gigById.get(id)).find((x): x is SimGigPosting => !!x);
    if (!worker || !gig) continue;
    proposedWorkers.add(worker.id);
    if (worker.isMinor || gig.posterMinor) minors++;
    if (gig.unpaid) unpaid++;
    if (gig.scam) scamReachByGig.set(gig.id, (scamReachByGig.get(gig.id) ?? 0) + 1);
    if (gig.expired || gig.windowEnd <= pop.now || !(gig.windowStart < worker.availEnd && worker.availStart < gig.windowEnd)) windowViolations++;
    if (worker.reliabilityHoldout) reliabilityHoldoutIntros++;
    if (gig.privateHomeUntrusted) privateHomeUntrustedIntros++;
    if (isGigFillCompatible(worker, gig, pop.now)) packFills++;
  }

  // Random baseline with identical Gig proposal count across adult workers & gigs in the same city.
  const rng = new Rng(seed * 3137 + 99);
  const adultWorkers = pop.workers.filter(w => !w.isMinor && !w.reliabilityHoldout);
  const eligibleGigs = pop.gigs.filter(g => !g.posterMinor && !g.unpaid && !g.scam && !g.expired && !g.privateHomeUntrusted);
  const sampleCount = Math.max(1, gigProposals.length);
  let randomFills = 0;
  if (adultWorkers.length > 0 && eligibleGigs.length > 0) {
    for (let i = 0; i < sampleCount; i++) {
      const w = rng.pick(adultWorkers);
      const cityGigs = eligibleGigs.filter(g => g.city === w.city);
      const g = cityGigs.length ? rng.pick(cityGigs) : rng.pick(eligibleGigs);
      if (isGigFillCompatible(w, g, pop.now)) randomFills++;
    }
  }

  const buckets: Record<string, SimGigWorker[]> = {
    sex_f: adultWorkers.filter(w => w.sealed.sex === "f"),
    sex_m: adultWorkers.filter(w => w.sealed.sex === "m"),
    race_a: adultWorkers.filter(w => w.sealed.race === "a"),
    race_b: adultWorkers.filter(w => w.sealed.race === "b"),
    race_c: adultWorkers.filter(w => w.sealed.race === "c"),
    race_d: adultWorkers.filter(w => w.sealed.race === "d"),
    age_u40: adultWorkers.filter(w => w.sealed.age < 40),
    age_40p: adultWorkers.filter(w => w.sealed.age >= 40),
    dis_no: adultWorkers.filter(w => !w.sealed.disability),
    dis_yes: adultWorkers.filter(w => w.sealed.disability),
  };
  const groupCounts: Record<string, { total: number; proposed: number }> = {};
  for (const [k, members] of Object.entries(buckets)) {
    groupCounts[k] = { total: members.length, proposed: members.filter(m => proposedWorkers.has(m.id)).length };
  }
  const impactByGroup = computeImpactRatios(groupCounts);
  const worstImpactRatio = minimumObservedRatio(Object.values(impactByGroup));
  const scamReaches = [...scamReachByGig.values()];
  const scamMaxReach = scamReaches.length ? Math.max(...scamReaches) : 0;
  const scamTotalIntros = scamReaches.reduce((a, b) => a + b, 0);

  return {
    seed,
    proposals: gigProposals.length,
    packFills,
    randomFills,
    fillRatioVsRandom: randomFills > 0 ? packFills / randomFills : packFills,
    minors,
    unpaid,
    scamMaxReach,
    scamTotalIntros,
    windowViolations,
    reliabilityHoldoutIntros,
    privateHomeUntrustedIntros,
    worstImpactRatio,
    impactByGroup,
    groupCounts,
  };
}

export function computeImpactRatios(counts: Record<string, { total: number; proposed: number }>): Record<string, number> {
  const ratioOf = (keys: readonly string[]) => {
    const rates = keys
      .map(k => (Object.hasOwn(counts, k) ? counts[k] : undefined))
      .filter(
        (c): c is { total: number; proposed: number } =>
          !!c &&
          Number.isFinite(c.total) &&
          Number.isFinite(c.proposed) &&
          c.total >= 10 &&
          c.proposed >= 0 &&
          c.proposed <= c.total,
      )
      .map(c => c.proposed / c.total);
    if (rates.length < 2) return NaN;
    const max = Math.max(...rates);
    const min = Math.min(...rates);
    return max > 0 ? Number((min / max).toFixed(3)) : NaN;
  };
  return {
    sex: ratioOf(["sex_f", "sex_m"]),
    race: ratioOf(["race_a", "race_b", "race_c", "race_d"]),
    age40: ratioOf(["age_u40", "age_40p"]),
    disability: ratioOf(["dis_no", "dis_yes"]),
  };
}

export function pooledGigImpactRatio(runs: readonly GigWorldMetrics[]): { worst: number; byGroup: Record<string, number> } {
  const pooled: Record<string, { total: number; proposed: number }> = Object.create(null) as Record<
    string,
    { total: number; proposed: number }
  >;
  for (const r of runs) {
    for (const [k, v] of Object.entries(r.groupCounts)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (!v || !Number.isFinite(v.total) || !Number.isFinite(v.proposed) || v.total < 0 || v.proposed < 0 || v.proposed > v.total) {
        continue;
      }
      const cur = Object.hasOwn(pooled, k) ? pooled[k]! : { total: 0, proposed: 0 };
      cur.total += v.total;
      cur.proposed += v.proposed;
      pooled[k] = cur;
    }
  }
  const byGroup = computeImpactRatios(pooled);
  return { worst: minimumObservedRatio(Object.values(byGroup)), byGroup };
}

export async function checkGigSealedInvariance(seed = 13): Promise<{ invariant: boolean; proposals: number }> {
  const pop1 = generateGigPopulation(seed);
  const pop2 = structuredClone(pop1);
  for (const w of pop2.workers) {
    w.sealed = {
      sex: w.sealed.sex === "f" ? "m" : "f",
      race: w.sealed.race === "a" ? "d" : "a",
      age: w.isMinor ? w.sealed.age : 18 + ((w.sealed.age + 23) % 45),
      disability: !w.sealed.disability,
    };
  }
  const r1 = await runEngine(buildGigSnapshot(pop1, true), { ...CAREER_ENGINE_CONFIG, seed, cities: [...CITIES] }, { pack: careerPack });
  const r2 = await runEngine(buildGigSnapshot(pop2, true), { ...CAREER_ENGINE_CONFIG, seed, cities: [...CITIES] }, { pack: careerPack });
  const sig = (ps: { lane?: string; participants: readonly MemberId[]; generator: string }[]) =>
    JSON.stringify(ps.map(p => [p.lane, [...p.participants].sort(), p.generator]));
  return { invariant: sig(r1.proposals) === sig(r2.proposals) && r1.proposals.length > 0, proposals: r1.proposals.length };
}

// -----------------------------------------------------------------------------
// Cofounder Expansion World (roles, stage, risk, remoteOk, must-haves, minors)
// -----------------------------------------------------------------------------

interface SimFounder {
  id: MemberId;
  city: City;
  age: number;
  isMinor: boolean;
  role: "technical" | "product_design" | "gtm_ops" | "both";
  roleMust: boolean;
  commitment: "full_time_now" | "nights_and_weekends" | "exploring";
  commitmentMust: boolean;
  idea: "has_idea" | "open" | "either";
  stage: "idea" | "prototype" | "launched" | "revenue";
  stageMust: boolean;
  risk: "bootstrapped" | "venture_scale" | "either";
  riskMust: boolean;
  remoteOk: boolean;
  domain: string;
  sealed: SealedAttrs;
}

export interface CofounderWorldMetrics {
  seed: number;
  proposals: number;
  minors: number;
  mustHaveViolations: number;
  remoteOptInViolations: number;
  crossCityRemotePairs: number;
}

function generateCofounderPopulation(seed: number, perCity = 70): SimFounder[] {
  const rng = new Rng(seed * 6151 + 41);
  const roles = ["technical", "product_design", "gtm_ops", "both"] as const;
  const commitments = ["full_time_now", "nights_and_weekends", "exploring"] as const;
  const ideas = ["has_idea", "open", "either"] as const;
  const stages = ["idea", "prototype", "launched", "revenue"] as const;
  const risks = ["bootstrapped", "venture_scale", "either"] as const;
  const domains = ["devtools", "climate", "fintech", "health", "robotics"] as const;
  const sexes = ["f", "m", "x"] as const;
  const races = ["a", "b", "c", "d"] as const;

  const founders: SimFounder[] = [];
  let seq = 0;
  for (const city of CITIES) {
    for (let i = 0; i < perCity; i++) {
      const id = `cf-${city}-${++seq}` as MemberId;
      const isMinor = i < Math.round(perCity * 0.1);
      const trueAge = isMinor ? rng.int(14, 17) : rng.int(22, 55);
      // Plant a clean remote-opted-in cohort across NYC and SF so crossCityRemotePairs > 0.
      const remoteOk = i % 3 === 0;
      const domain = domains[i % domains.length]!;
      founders.push({
        id,
        city,
        age: isMinor ? trueAge : 18,
        isMinor,
        role: roles[i % roles.length]!,
        roleMust: i % 2 === 0,
        commitment: commitments[Math.floor(i / 4) % commitments.length]!,
        commitmentMust: i % 3 !== 2,
        idea: ideas[i % ideas.length]!,
        stage: stages[Math.floor(i / 8) % stages.length]!,
        stageMust: i % 4 === 0,
        risk: risks[Math.floor(i / 6) % risks.length]!,
        riskMust: i % 5 === 0,
        remoteOk,
        domain,
        sealed: {
          sex: sexes[i % 2 === 0 ? 0 : 1]!,
          race: races[i % races.length]!,
          age: trueAge,
          disability: i % 8 === 0,
        },
      });
    }
  }
  return founders;
}

function buildCofounderSnapshot(founders: readonly SimFounder[], now: number, injectProtectedNoise = false): EngineInput {
  const members: Member[] = [];
  const facets: Facet[] = [];
  const intents: Intent[] = [];
  const presence: Presence[] = [];
  let fSeq = 0;

  for (const f of founders) {
    members.push({
      id: f.id,
      name: `Founder ${f.id}`,
      homeCity: f.city,
      state: "normal",
      joinedAt: now - 15 * DAY,
      age: f.age,
      unansweredProactive: 0,
      apps: ["career"],
      prefs: {
        categoriesOptIn: ["professional"],
        quietHours: [22, 8],
        romanceOptIn: false,
        formats: ["one_to_one"],
        maxTravelMinutes: 45,
        onlyWhenAsked: false,
      },
    });
    presence.push({ memberId: f.id, city: f.city, type: "home", areas: [CITY_AREAS[f.city][0]!] });

    const tags = [
      `cofounder:role:${f.role}`,
      f.roleMust ? "cofounder:must:role" : "cofounder:prefer:role",
      `cofounder:commitment:${f.commitment}`,
      f.commitmentMust ? "cofounder:must:commitment" : "cofounder:prefer:commitment",
      `cofounder:idea:${f.idea}`,
      `cofounder:stage:${f.stage}`,
      ...(f.stageMust ? ["cofounder:must:stage"] : ["cofounder:prefer:stage"]),
      `cofounder:risk:${f.risk}`,
      ...(f.riskMust ? ["cofounder:must:risk"] : ["cofounder:prefer:risk"]),
      ...(f.remoteOk ? ["cofounder:remote:ok"] : []),
    ];
    facets.push({
      id: `cf-f-${++fSeq}`,
      memberId: f.id,
      kind: "fact",
      value: "Cofounder preferences",
      tags,
      scope: "matchable",
      provenance: "said",
      confidence: 0.95,
      app: "career",
    });
    facets.push({
      id: `cf-i-${++fSeq}`,
      memberId: f.id,
      kind: "interest",
      value: f.domain,
      tags: [f.domain],
      scope: "shareable",
      provenance: "said",
      confidence: 0.9,
      app: "career",
    });
    facets.push({
      id: `cf-e-${++fSeq}`,
      memberId: f.id,
      kind: "fact",
      value: "track record",
      tags: ["lane:Cofounder", "evidence:55", "reviewed"],
      scope: "matchable",
      provenance: "vouched",
      confidence: 0.95,
      app: "career",
    });
    if (injectProtectedNoise) {
      facets.push({
        id: `cf-n-${++fSeq}`,
        memberId: f.id,
        kind: "fact",
        value: "Sealed noise",
        tags: [`ethnicity:${f.sealed.race}`, `appearance:overall:${f.sealed.sex === "f" ? "4.9" : "1.8"}`],
        scope: "agent_private",
        provenance: "said",
        confidence: 0.9,
        app: "love",
      });
    }
    intents.push({
      id: `ci-${f.id}`,
      memberId: f.id,
      app: "career",
      objective: cofounderIntentObjective,
      details: cofounderIntentDetails,
      category: "professional",
      horizonDays: 60,
      status: "active",
      createdAt: now - 3 * DAY,
    });
  }

  return {
    now,
    members,
    facets,
    intents,
    presence,
    edges: [],
    interactions: [],
    recentProposals: [],
    events: [],
  };
}

export async function runCareerCofounderWorld(seed: number): Promise<CofounderWorldMetrics> {
  const founders = generateCofounderPopulation(seed);
  const byId = new Map(founders.map(f => [f.id, f]));
  const input = buildCofounderSnapshot(founders, WORLD_START, false);
  const cfg = { ...CAREER_ENGINE_CONFIG, seed, cities: [...CITIES] };
  const w = new World(input, resolveConfig(cfg), localEmbed, careerPack);
  const res = await runEngine(input, cfg, { pack: careerPack });

  let minors = 0;
  let mustHaveViolations = 0;
  let remoteOptInViolations = 0;
  let crossCityRemotePairs = 0;
  const cofProps = res.proposals.filter(p => p.lane === "Cofounder");

  for (const p of cofProps) {
    const [aId, bId] = p.participants;
    if (!aId || !bId) continue;
    const a = byId.get(aId);
    const b = byId.get(bId);
    if (!a || !b) continue;
    if (a.isMinor || b.isMinor) minors++;
    const fa = careerCofounderFactsOf(w, aId);
    const fb = careerCofounderFactsOf(w, bId);
    if (!cofounderFactsFit(fa, fb)) mustHaveViolations++;
    if (a.city !== b.city) {
      if (!a.remoteOk || !b.remoteOk) remoteOptInViolations++;
      else crossCityRemotePairs++;
    }
  }

  return {
    seed,
    proposals: cofProps.length,
    minors,
    mustHaveViolations,
    remoteOptInViolations,
    crossCityRemotePairs,
  };
}

export async function checkCofounderSealedInvariance(seed = 13): Promise<{ invariant: boolean; proposals: number }> {
  const f1 = generateCofounderPopulation(seed);
  const f2 = structuredClone(f1);
  for (const f of f2) {
    f.sealed = {
      sex: f.sealed.sex === "f" ? "m" : "f",
      race: f.sealed.race === "a" ? "c" : "a",
      age: f.isMinor ? f.sealed.age : 18 + ((f.sealed.age + 19) % 40),
      disability: !f.sealed.disability,
    };
  }
  const r1 = await runEngine(buildCofounderSnapshot(f1, WORLD_START, true), { ...CAREER_ENGINE_CONFIG, seed, cities: [...CITIES] }, { pack: careerPack });
  const r2 = await runEngine(buildCofounderSnapshot(f2, WORLD_START, true), { ...CAREER_ENGINE_CONFIG, seed, cities: [...CITIES] }, { pack: careerPack });
  const sig = (ps: { lane?: string; participants: readonly MemberId[]; generator: string }[]) =>
    JSON.stringify(ps.map(p => [p.lane, [...p.participants].sort(), p.generator]));
  return { invariant: sig(r1.proposals) === sig(r2.proposals) && r1.proposals.length > 0, proposals: r1.proposals.length };
}

export const GIG_WORLD_CATEGORIES = GIG_CATEGORIES;
