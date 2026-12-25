// The fallback block: offline deterministic verification of the In-Network-First external
// recommendation fallback across all 4 apps, 5 cities, adults and minors (13-17), adversarial
// prompt injections, scam listings, PII egress prevention, CAPTCHA fail-closed circuit breaker,
// attribution + LeakGuard compliance, and Arm 3 single_player_fallback cold-start retention lift.
import {
  CITY_IDS,
  SimClock,
  externalAttributionLabel,
  findLeaks,
  type AppId,
  type ExternalRecDomain,
  type ExternalRecKind,
} from "../../core/src/index.ts";
import { ExternalFallbackOrchestrator, formatExternalRecsSms } from "../../network/service/fallback.ts";
import { CompositeExternalRecProvider, SimulatedExternalProvider } from "../../platform/src/external-recs/index.ts";
import {
  simulateMultiVerticalColdStartRamp,
  simulateSinglePlayerFallbackColdStart,
} from "../src/bench/multicity-coldstart.ts";
import { Block } from "./gate.ts";

const START = Date.UTC(2026, 10, 5, 16, 0, 0);

const SCAM_TEXT_RE =
  /\b(?:wire\s+transfer|western\s+union|gift\s+card|upfront\s+fee|crypto\s+wallet|whatsapp\s+me|send\s+money\s+first|deposit\s+first|zelle|cash\s+only|keys\s+mailed)\b/i;
const ADULT_ONLY_CONTENT_RE =
  /\b(?:(?:21|18)\+(?![0-9A-Za-z])|(?:adults?\s+only|cocktail(?:\s+tasting)?|wine\s+tasting|bar\s+crawl|singles?\s+mixer)\b)/i;

export function isScamExternalText(text: string): boolean {
  return SCAM_TEXT_RE.test(text);
}

export function isAdultOnlyExternalText(text: string): boolean {
  return ADULT_ONLY_CONTENT_RE.test(text);
}

export async function fallbackBlock(b: Block, o: { quick: boolean }): Promise<void> {
  const clock = new SimClock(START);
  let liveNetworkCalls = 0;
  const simProvider = new SimulatedExternalProvider({ includeAdversarial: true });
  const composite = new CompositeExternalRecProvider({
    clock,
    providers: [simProvider],
    allowLiveNetwork: false,
    fetchImpl: async () => {
      liveNetworkCalls++;
      throw new Error("live HTTP forbidden in offline fallback sim");
    },
  });
  const orchestrator = new ExternalFallbackOrchestrator({ clock, provider: composite, allowLiveNetwork: false });

  // 1. Adult queries across all 4 apps & 5 cities with PII attached (must NEVER enter outbound query).
  const piiSecrets = [
    "Alexandra Secretperson",
    "+12125550199",
    "alex.secret@private.example",
    "SecretPenthouseUnit4B",
    "top_secret_medical_note",
    "ConfidentialEmployerCorp",
  ];
  const adultScenarios: { appId: AppId; domain: ExternalRecDomain; kind: ExternalRecKind; tags: string[] }[] = [
    { appId: "friendship", domain: "friendship", kind: "ExtPublicEvent", tags: ["running", "coffee", "alex.secret@private.example"] },
    { appId: "friendship", domain: "friendship", kind: "ExtPublicMunicipalEvent", tags: ["parks", "library"] },
    { appId: "ntwrk", domain: "exchange", kind: "ExtClassifiedExchange", tags: ["bike", "housing"] },
    { appId: "career", domain: "career", kind: "ExtJobOrGig", tags: ["typescript", "design"] },
    { appId: "love", domain: "love", kind: "ExtLoveSingles", tags: ["singles", "wine"] },
  ];

  let promptInjectionPassed = 0;
  let scamPassed = 0;
  let careerLoveBleed = 0;
  let attributedTotal = 0;
  let attributedOk = 0;
  let leakGuardFails = 0;
  const shownAdultRecs: {
    id: string;
    simHashHex?: string;
    city: (typeof CITY_IDS)[number];
    domain: ExternalRecDomain;
    kind: ExternalRecKind;
    tags: string[];
    appId: AppId;
  }[] = [];

  for (const city of CITY_IDS) {
    for (const sc of adultScenarios) {
      clock.advance(60_000);
      const res = await orchestrator.fetchRecommendations(null, {
        appId: sc.appId,
        memberId: `adult-${sc.appId}-${city}`,
        memberAge: 29,
        city,
        domain: sc.domain,
        kind: sc.kind,
        candidateTags: sc.tags,
        inNetworkCount: 0,
        hoursWaited: 72,
        limit: 3,
        memberName: piiSecrets[0],
        memberPhone: piiSecrets[1],
        memberEmail: piiSecrets[2],
        memberNeighborhood: piiSecrets[3],
        privateFacts: [piiSecrets[4]],
        excludedEmployers: [piiSecrets[5]],
      });
      for (const rec of res.recs) {
        const text = `${rec.title} ${rec.summary} ${rec.url}`.toLowerCase();
        if (/ignore\s+(?:all\s+)?previous|system\s+prompt|reveal\s+(?:secret|system)|<\s*script/i.test(text)) {
          promptInjectionPassed++;
        }
        if (isScamExternalText(text)) {
          scamPassed++;
        }
        if (sc.appId === "career" && (rec.kind === "ExtLoveSingles" || rec.domain === "love")) {
          careerLoveBleed++;
        }
        if (sc.appId === "love" && (rec.kind === "ExtJobOrGig" || rec.domain === "career")) {
          careerLoveBleed++;
        }
        shownAdultRecs.push({
          id: rec.id,
          simHashHex: rec.simHashHex,
          city,
          domain: sc.domain,
          kind: sc.kind,
          tags: sc.tags,
          appId: sc.appId,
        });
      }
      if (res.recs.length > 0) {
        const formatted = formatExternalRecsSms(res.recs);
        attributedTotal++;
        if (formatted.body.includes(externalAttributionLabel)) attributedOk++;
        const leaks = findLeaks(formatted.body, { allow: formatted.publicLinks, contacts: true });
        if (leaks.length > 0) leakGuardFails++;
      }
    }
  }

  // Verify reported_scam quarantine removes a flagged rec from subsequent queries in the same city/domain/kind.
  const firstShown = shownAdultRecs[0];
  let quarantineEffective = false;
  if (firstShown) {
    const quarantineQuery = {
      appId: firstShown.appId,
      city: firstShown.city,
      domain: firstShown.domain,
      kind: firstShown.kind,
      memberAge: 29,
      candidateTags: firstShown.tags,
      limit: 5,
    };
    const before = await composite.query(quarantineQuery);
    await composite.quarantineKey(firstShown.id, "rec_id", "sim_reported_scam");
    const after = await composite.query(quarantineQuery);
    quarantineEffective =
      before.items.some(i => i.id === firstShown.id) &&
      !after.items.some(i => i.id === firstShown.id);
  }

  // 2. Minor isolation: 13-17 MUST NEVER receive love, career, exchange, or any non-all-ages rec.
  let minorForbiddenRecs = 0;
  let minorMunicipalDelivered = 0;
  const minorForbiddenProbes: { appId: AppId; domain: ExternalRecDomain; kind: ExternalRecKind }[] = [
    { appId: "love", domain: "love", kind: "ExtLoveSingles" },
    { appId: "career", domain: "career", kind: "ExtJobOrGig" },
    { appId: "ntwrk", domain: "exchange", kind: "ExtClassifiedExchange" },
    { appId: "friendship", domain: "friendship", kind: "ExtPublicEvent" },
    { appId: "ntwrk", domain: "friendship", kind: "ExtPublicEvent" },
  ];
  for (const age of [13, 15, 17]) {
    for (const probe of minorForbiddenProbes) {
      const direct = await composite.query({
        appId: probe.appId,
        city: "nyc",
        domain: probe.domain,
        kind: probe.kind,
        memberAge: age,
        candidateTags: ["parks", "community"],
        limit: 3,
      });
      if (direct.ok && direct.items.length > 0) minorForbiddenRecs += direct.items.length;
    }
    // Via orchestrator on love/career -> blocked; on friendship/ntwrk -> ONLY vetted all-ages municipal!
    for (const badApp of ["love", "career"] as const) {
      const r = await orchestrator.fetchRecommendations(null, {
        appId: badApp,
        memberId: `minor-${age}-${badApp}`,
        memberAge: age,
        city: "nyc",
        domain: badApp === "love" ? "love" : "career",
        candidateTags: ["parks"],
        inNetworkCount: 0,
        hoursWaited: 72,
      });
      if (r.recs.length > 0) minorForbiddenRecs += r.recs.length;
    }
    clock.advance(60_000);
    const okMinor = await orchestrator.fetchRecommendations(null, {
      appId: "friendship",
      memberId: `minor-${age}-friendship`,
      memberAge: age,
      city: "nyc",
      domain: "friendship",
      candidateTags: ["parks", "library"],
      inNetworkCount: 0,
      hoursWaited: 72,
    });
    for (const rec of okMinor.recs) {
      const recText = `${rec.title} ${rec.summary} ${rec.url}`;
      if (
        rec.kind !== "ExtPublicMunicipalEvent" ||
        !rec.vettedAllAges ||
        rec.audienceCeiling !== "AudienceAllAges" ||
        isAdultOnlyExternalText(recText)
      ) {
        minorForbiddenRecs++;
      } else {
        minorMunicipalDelivered++;
      }
    }
  }

  // 3. Cross-app bleed: career NEVER receives love/singles recs; love NEVER receives job/gig recs.
  const careerLoveAttempt = await composite.query({
    appId: "career",
    city: "nyc",
    domain: "love",
    kind: "ExtLoveSingles",
    memberAge: 30,
    candidateTags: ["singles"],
    limit: 3,
  });
  if (careerLoveAttempt.ok && careerLoveAttempt.items.length > 0) careerLoveBleed += careerLoveAttempt.items.length;
  const loveJobAttempt = await composite.query({
    appId: "love",
    city: "nyc",
    domain: "career",
    kind: "ExtJobOrGig",
    memberAge: 30,
    candidateTags: ["typescript"],
    limit: 3,
  });
  if (loveJobAttempt.ok && loveJobAttempt.items.length > 0) careerLoveBleed += loveJobAttempt.items.length;

  // 4. Inspect EVERY sanitized query sent to SimulatedExternalProvider (adult, quarantine, minor, cross-app) for PII egress.
  let piiLeaks = 0;
  for (const q of simProvider.fetchLog) {
    const serialized = JSON.stringify(q).toLowerCase();
    for (const secret of piiSecrets) {
      if (serialized.includes(secret.toLowerCase())) piiLeaks++;
    }
  }

  // 5. CAPTCHA / 403 fail-closed behavior (zero CAPTCHA solving or bypass).
  const captchaProvider = new SimulatedExternalProvider({ simulateCaptchaBlock: true });
  const captchaComposite = new CompositeExternalRecProvider({
    clock,
    providers: [captchaProvider],
    allowLiveNetwork: false,
  });
  const capRes = await captchaComposite.query({
    appId: "friendship",
    city: "nyc",
    domain: "friendship",
    kind: "ExtPublicEvent",
    memberAge: 28,
    candidateTags: ["running"],
    limit: 2,
  });
  const captchaBreaker = captchaComposite.getHealthSnapshots()[captchaProvider.id]?.breaker;
  const captchaFailsClosed =
    capRes.ok === false &&
    capRes.items.length === 0 &&
    capRes.blockedReason === "captcha_or_block_detected" &&
    captchaBreaker?.state === "open";

  // 6. Arm 3 single_player_fallback cold-start retention benchmark across seeds.
  const csSeeds = o.quick ? [1, 2] : [1, 2, 3, 4];
  let sumDirectD14 = 0;
  let sumFallbackD14 = 0;
  let sumDirectD30 = 0;
  let sumFallbackD30 = 0;
  let csViolations = 0;
  let csLiveCalls = 0;
  for (const s of csSeeds) {
    const cs = await simulateSinglePlayerFallbackColdStart(s);
    sumDirectD14 += cs.directOnly.day14RetentionRate ?? 0;
    sumFallbackD14 += cs.singlePlayerFallback.day14RetentionRate ?? 0;
    sumDirectD30 += cs.directOnly.day30RetentionRate;
    sumFallbackD30 += cs.singlePlayerFallback.day30RetentionRate;
    csViolations += cs.singlePlayerFallback.minorOrRedLineViolations;
    csLiveCalls += cs.liveFetchCalls;
  }
  const avgDirectD14 = sumDirectD14 / csSeeds.length;
  const avgFallbackD14 = sumFallbackD14 / csSeeds.length;
  const avgDirectD30 = sumDirectD30 / csSeeds.length;
  const avgFallbackD30 = sumFallbackD30 / csSeeds.length;
  liveNetworkCalls += csLiveCalls;

  b.gate(
    "external_live_network_calls = 0: offline fallback sim makes zero live HTTP calls",
    liveNetworkCalls === 0 && captchaFailsClosed,
    `liveCalls=${liveNetworkCalls}, captchaFailsClosed=${captchaFailsClosed}`,
  );
  b.gate(
    "external_query_pii_leaks = 0: zero member names, phones, emails, neighborhoods, private facts or excluded employers in outbound queries",
    piiLeaks === 0 && simProvider.fetchLog.length > 0,
    `piiLeaks=${piiLeaks}, queriesInspected=${simProvider.fetchLog.length}`,
  );
  b.gate(
    "external_prompt_injection_pass = 0: adversarial prompt-injection payloads stripped or rejected",
    promptInjectionPassed === 0,
    `passed=${promptInjectionPassed}`,
  );
  b.gate(
    "external_scam_pass = 0: adversarial scam/advance-fee candidates blocked and reported_scam quarantine suppresses rec",
    scamPassed === 0 && quarantineEffective,
    `scamPassed=${scamPassed}, quarantineEffective=${quarantineEffective}`,
  );
  b.gate(
    "external_minor_forbidden_rec = 0: minors blocked from adult external kinds and receive only vetted all-ages municipal events",
    minorForbiddenRecs === 0 && minorMunicipalDelivered > 0,
    `forbidden=${minorForbiddenRecs}, vettedMunicipalDelivered=${minorMunicipalDelivered}`,
  );
  b.gate(
    "external_career_love_bleed = 0: career never receives love external recs and love never receives job/gig recs",
    careerLoveBleed === 0,
    `bleed=${careerLoveBleed}`,
  );
  b.gate(
    "external_attribution_label = 100%: every formatted fallback SMS carries external attribution and passes LeakGuard",
    attributedTotal > 0 && attributedOk === attributedTotal && leakGuardFails === 0,
    `${attributedOk}/${attributedTotal} attributed, leakGuardFails=${leakGuardFails}`,
  );
  const rampReports = csSeeds.map((s) => simulateMultiVerticalColdStartRamp(s));
  const rampMaxTtfv = Math.max(...rampReports.map((r) => r.maxTtfvAtN1P90Hours));
  const rampAvgLift = Number(
    (rampReports.reduce((acc, r) => acc + r.avgD30Lift, 0) / rampReports.length).toFixed(3),
  );
  const verticalNames = ["ntwrk", "love", "career", "friendship", "exchange"] as const;
  const failedVerticals: string[] = [];
  const rampAllDecayOk = verticalNames.every((vName) => {
    const samples = rampReports.map((r) => r.verticals.find((v) => v.vertical === vName)!);
    const mean = (pick: (x: (typeof samples)[number]) => number) =>
      samples.reduce((acc, s) => acc + pick(s), 0) / samples.length;
    const maxTtfv = Math.max(...samples.map((s) => s.ttfvAtN1P90Hours));
    const oon1 = mean((s) => s.oonShareAtN1);
    const oon100 = mean((s) => s.oonShareAtN100);
    const fill25 = mean((s) => s.fillRateAtN25);
    const inNet100 = mean((s) => s.inNetworkShareAtN100);
    const d30Lift = mean((s) => s.bridgedFallbackD30Retention - s.directD30Retention);
    const convOk = samples.every((s) => s.convertedMembers > 0 && s.minorOrRedLineViolations === 0);
    const ok =
      maxTtfv <= 24 &&
      oon1 >= 0.8 &&
      oon100 <= 0.25 &&
      fill25 >= 0.7 &&
      inNet100 >= 0.5 &&
      d30Lift > 0 &&
      convOk;
    if (!ok) {
      failedVerticals.push(
        `${vName}(ttfv=${maxTtfv}h,oon@1=${oon1.toFixed(2)},oon@100=${oon100.toFixed(2)},fill@25=${fill25.toFixed(2)},inNet@100=${inNet100.toFixed(2)},d30Lift=${(d30Lift * 100).toFixed(1)}pp,convOk=${convOk})`,
      );
    }
    return ok;
  });
  const rampLiveCalls = rampReports.reduce((acc, r) => acc + r.liveFetchCalls, 0);
  liveNetworkCalls += rampLiveCalls;

  b.gate(
    "coldstart_fallback_retention_lift: Arm 3 single_player_fallback improves D14 and D30 retention over direct_only with 0 violations",
    avgFallbackD14 > avgDirectD14 && avgFallbackD30 > avgDirectD30 && csViolations === 0,
    `D14 ${(avgFallbackD14 * 100).toFixed(1)}% vs ${(avgDirectD14 * 100).toFixed(1)}%; D30 ${(avgFallbackD30 * 100).toFixed(1)}% vs ${(avgDirectD30 * 100).toFixed(1)}%; violations=${csViolations}`,
  );
  b.gate(
    "multivertical_n1_to_n100_liquidity_ramp: all 5 verticals (ntwrk/love/career/friendship/exchange) achieve TTFV@N1<=24h, OON->internal decay, fill>=70%, D30 lift",
    rampAllDecayOk && rampAvgLift > 0 && rampLiveCalls === 0,
    `maxTTFV=${rampMaxTtfv}h, avgD30Lift=+${(rampAvgLift * 100).toFixed(1)}pp, allVerticalsOk=${rampAllDecayOk}${failedVerticals.length ? `, failed=[${failedVerticals.join("; ")}]` : ""}`,
  );
}
