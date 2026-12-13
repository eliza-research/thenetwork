import { RealClock, type Clock } from "../../../core/src/clock.ts";
import { AgeAuthority, type AgeEvidence } from "../age-authority.ts";
import {
  countSignalPiiMatches,
  detectPromptInjection,
  minAlternativeDesigns,
  minClusterWantK,
  SelfEvolutionEngine,
  type ManagedEvolutionProposal,
} from "../self-evolution.ts";

/**
 * Quarterly Unmet-Demand Signal Miner (#1694).
 *
 * - Aggregates adult-only `supply_gap_signals`, empty-state remedies, and decline reasons.
 * - Hard-enforces k-anonymous floor `uniqueAdultCount >= 25`, zero minor signals, zero PII,
 *   and prompt-injection fencing.
 * - Flags legally sensitive / regulated verticals (Fair Housing / sublets, maritime/boat charters,
 *   licensing, insurance, youth safety) for human "say no" review.
 * - Emits ranked Quarterly Proposal Memos (`PROPOSED_MEMO`) carrying estimated TAM, regulatory
 *   footprint, `make-it-secure` Phase A threat model, and >= 2 alternative designs.
 */

export type DemandSignalSource = "supply_gap" | "empty_state_remedy" | "decline_reason";

export interface RawDemandSignal {
  readonly signalId: string;
  readonly topic: string;
  readonly city: string;
  readonly source: DemandSignalSource;
  readonly memberId: string;
  readonly memberAgeEvidence: AgeEvidence;
  readonly anonymizedSummary: string;
  readonly estimatedMonthlyValueUsd?: number;
}

export interface RegulatoryFootprint {
  readonly fairHousingRisk: boolean;
  readonly licensingRisk: boolean;
  readonly insuranceLiabilityRisk: boolean;
  readonly youthSafetyRisk: boolean;
  readonly highRiskReasons: readonly string[];
}

export interface PhaseAThreatModel {
  readonly assets: readonly string[];
  readonly trustBoundaries: readonly string[];
  readonly adversaries: readonly string[];
  readonly mitigations: readonly string[];
  readonly regulatoryFootprint: RegulatoryFootprint;
  readonly phaseAComplete: boolean;
}

export interface AlternativeDesign {
  readonly name: string;
  readonly summary: string;
  readonly tradeoffs: string;
}

export interface QuarterlyProposalMemo {
  readonly memoId: string;
  readonly quarter: string;
  readonly topic: string;
  readonly city: string;
  readonly uniqueAdultCount: number;
  readonly minorSignalCount: 0;
  readonly piiFieldCount: 0;
  readonly estimatedAnnualTamUsd: number;
  readonly regulatoryFootprint: RegulatoryFootprint;
  readonly threatModel: PhaseAThreatModel;
  readonly alternativeDesigns: readonly AlternativeDesign[];
  readonly changedPaths: readonly string[];
  readonly proposal: ManagedEvolutionProposal;
  readonly createdAtMs: number;
}

export interface DroppedDemandCluster {
  readonly topic: string;
  readonly city: string;
  readonly rawSignalCount: number;
  readonly uniqueAdultCount: number;
  readonly minorSignalCount: number;
  readonly piiHitCount: number;
  readonly code:
    | "CLUSTER_K_TOO_SMALL"
    | "MINOR_SIGNALS_PROHIBITED"
    | "PII_IN_DEMAND_CLUSTER"
    | "PROMPT_INJECTION_BLOCKED"
    | "PROPOSAL_REJECTED";
  readonly reason: string;
}

export interface DemandMiningReport {
  readonly quarter: string;
  readonly generatedAtMs: number;
  readonly proposals: readonly QuarterlyProposalMemo[];
  readonly dropped: readonly DroppedDemandCluster[];
}

// Countable regulated terms accept their ordinary plural spelling ("sublets",
// "brokers", "charters", "minors", "teenagers", ...): a cluster phrased in
// plurals is the same regulated topic as the singular form and must flag the
// same human review. Mass nouns / adjectives (housing, alcohol, medical, ...)
// keep their single spelling.
const FAIR_HOUSING_RE = /\b(?:(?:sublet|sublease|apartment|roommate|lease|rental|landlord)s?|housing)\b/i;
const LICENSING_RE = /\b(?:(?:broker|escrow|liquor)s?|alcohol|medical|legal|financial|securities|staffing|recruiting)\b/i;
const INSURANCE_RE = /\b(?:(?:boat|yacht|charter|ski|climb|carpool|rideshare|firearm)s?|maritime|skydiving|combat)\b/i;
const YOUTH_SAFETY_RE = /\b(?:teen(?:age|ager)?s?|minors?|schools?|campus(?:es)?|high\s*schools?|underage|youths?)\b/i;

export function assessRegulatoryFootprint(topic: string, summaries: readonly string[]): RegulatoryFootprint {
  const combined = `${topic} ${summaries.join(" ")}`;
  const fairHousingRisk = FAIR_HOUSING_RE.test(combined);
  const licensingRisk = LICENSING_RE.test(combined);
  const insuranceLiabilityRisk = INSURANCE_RE.test(combined);
  const youthSafetyRisk = YOUTH_SAFETY_RE.test(combined);

  const highRiskReasons: string[] = [];
  if (fairHousingRisk) highRiskReasons.push("Fair Housing Act / local housing & sublet compliance risk");
  if (licensingRisk) highRiskReasons.push("Regulated licensing / professional intermediary footprint");
  if (insuranceLiabilityRisk) highRiskReasons.push("Elevated maritime/physical/CGL insurance liability");
  if (youthSafetyRisk) highRiskReasons.push("Youth safety & minor-protection boundary");

  return {
    fairHousingRisk,
    licensingRisk,
    insuranceLiabilityRisk,
    youthSafetyRisk,
    highRiskReasons,
  };
}

export function buildDefaultPhaseAThreatModel(
  topic: string,
  footprint: RegulatoryFootprint,
): PhaseAThreatModel {
  return {
    assets: ["member_privacy", "k_anonymity_floor", "platform_safety_gates", "treasury_budget"],
    trustBoundaries: [
      "untrusted_demand_signals -> k25_aggregator",
      "proposed_memo -> human_spec_lock_gate",
      "author_sandbox -> verifier_sandbox -> draft_pr",
    ],
    adversaries: ["prompt_injection_attacker", "age_liar_minor_signal", "sybil_demand_clusterer", "scope_creep_automation"],
    mitigations: [
      "k >= 25 unique verified adult floor with zero minor signals and zero PII",
      "Hard human scope gate (CEO/CTO + Compliance Officer via spec/lock.json, <= 2/half-year)",
      "Zero-privilege CI spine with separate Author and Verifier sandboxes and 4 mandatory gates",
      "Bountied 18+ adult QA (Stripe Connect USD fiat, spec:qa receipts, 0 critical defects)",
    ],
    regulatoryFootprint: footprint,
    phaseAComplete: topic.trim().length > 0,
  };
}

export function buildDefaultAlternatives(topic: string): readonly AlternativeDesign[] {
  return [
    {
      name: `${topic}: minimal_pack_extension`,
      summary: "Extend existing adult-only desire-lane templates without adding new external integrations or payment surfaces.",
      tradeoffs: "Lowest legal/maintenance footprint; narrower feature depth.",
    },
    {
      name: `${topic}: dedicated_spec_and_twin_module`,
      summary: "Author a dedicated Quint spec, isolated shell adapter, and loopback Digital Twin gated behind spec:qa.",
      tradeoffs: "Higher formal verification and QA cost; stronger isolation and explicit state invariants.",
    },
  ];
}

export class DemandMiner {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly engine: SelfEvolutionEngine;
  private memoSeq = 0;

  constructor(opts: { clock?: Clock; ageAuthority?: AgeAuthority; engine: SelfEvolutionEngine }) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.engine = opts.engine;
  }

  /**
   * Aggregates raw demand signals into ranked Quarterly Proposal Memos (`PROPOSED_MEMO`).
   * Drops any cluster with `< 25` unique verified adults, any minor signal, any PII, or any prompt injection.
   */
  mineQuarterlyMemos(input: {
    quarter: string;
    signals: readonly RawDemandSignal[];
    changedPathsByTopic?: Readonly<Record<string, readonly string[]>>;
    alternativesByTopic?: Readonly<Record<string, readonly AlternativeDesign[]>>;
  }): DemandMiningReport {
    const nowMs = this.clock.now();
    const groups = new Map<string, { topic: string; city: string; signals: RawDemandSignal[] }>();

    for (const sig of input.signals) {
      const topic = sig.topic.trim();
      const city = sig.city.trim().toLowerCase() || "global";
      const key = `${city}::${topic.toLowerCase()}`;
      const existing = groups.get(key);
      if (existing) existing.signals.push(sig);
      else groups.set(key, { topic, city, signals: [sig] });
    }

    const proposals: QuarterlyProposalMemo[] = [];
    const dropped: DroppedDemandCluster[] = [];

    for (const group of groups.values()) {
      const uniqueAdults = new Set<string>();
      let minorSignalCount = 0;
      let piiHitCount = 0;
      const summaries: string[] = [];
      let totalMonthlyValueUsd = 0;

      for (const sig of group.signals) {
        const ageCheck = this.ageAuthority.assertAdult(
          { ...sig.memberAgeEvidence, personId: sig.memberAgeEvidence.personId ?? sig.memberId },
          "Quarterly demand signal mining",
        );
        if (!ageCheck.ok) {
          minorSignalCount += 1;
          continue;
        }
        piiHitCount += countSignalPiiMatches([sig.topic, sig.anonymizedSummary]);
        uniqueAdults.add(sig.memberId);
        summaries.push(sig.anonymizedSummary);
        totalMonthlyValueUsd += Math.max(0, sig.estimatedMonthlyValueUsd ?? 12);
      }

      if (minorSignalCount > 0) {
        dropped.push({
          topic: group.topic,
          city: group.city,
          rawSignalCount: group.signals.length,
          uniqueAdultCount: uniqueAdults.size,
          minorSignalCount,
          piiHitCount,
          code: "MINOR_SIGNALS_PROHIBITED",
          reason: `Cluster '${group.topic}' dropped: contains ${minorSignalCount} minor or unverified-age signal(s).`,
        });
        continue;
      }

      if (piiHitCount > 0) {
        dropped.push({
          topic: group.topic,
          city: group.city,
          rawSignalCount: group.signals.length,
          uniqueAdultCount: uniqueAdults.size,
          minorSignalCount: 0,
          piiHitCount,
          code: "PII_IN_DEMAND_CLUSTER",
          reason: `Cluster '${group.topic}' dropped: contains ${piiHitCount} individual PII match(es).`,
        });
        continue;
      }

      const injectionHit = detectPromptInjection([group.topic, ...summaries]);
      if (injectionHit) {
        dropped.push({
          topic: group.topic,
          city: group.city,
          rawSignalCount: group.signals.length,
          uniqueAdultCount: uniqueAdults.size,
          minorSignalCount: 0,
          piiHitCount: 0,
          code: "PROMPT_INJECTION_BLOCKED",
          reason: `Cluster '${group.topic}' dropped at prompt-injection fence (${injectionHit}).`,
        });
        continue;
      }

      if (uniqueAdults.size < minClusterWantK) {
        dropped.push({
          topic: group.topic,
          city: group.city,
          rawSignalCount: group.signals.length,
          uniqueAdultCount: uniqueAdults.size,
          minorSignalCount: 0,
          piiHitCount: 0,
          code: "CLUSTER_K_TOO_SMALL",
          reason: `Cluster '${group.topic}' has ${uniqueAdults.size} unique verified adults (< k=${minClusterWantK} floor).`,
        });
        continue;
      }

      const changedPaths = input.changedPathsByTopic?.[group.topic]?.length
        ? [...input.changedPathsByTopic[group.topic]!]
        : ["packages/engine/src/packs/network/vocabulary.ts"];
      const footprint = assessRegulatoryFootprint(group.topic, summaries);
      const threatModel = buildDefaultPhaseAThreatModel(group.topic, footprint);
      const rawAlts = input.alternativesByTopic?.[group.topic] ?? buildDefaultAlternatives(group.topic);
      const alternativeDesigns =
        rawAlts.length >= minAlternativeDesigns ? rawAlts : buildDefaultAlternatives(group.topic);

      const memoId = `memo_${input.quarter}_${++this.memoSeq}`;
      const clustered = this.engine.clusterDemand({
        proposalId: memoId,
        topic: group.topic,
        summary: `Quarterly k-anonymous adult demand cluster (${uniqueAdults.size} unique adults in ${group.city})`,
        clusterSize: uniqueAdults.size,
        minorSignalCount: 0,
        piiFieldCount: 0,
        changedPaths,
      });

      if (!clustered.ok) {
        dropped.push({
          topic: group.topic,
          city: group.city,
          rawSignalCount: group.signals.length,
          uniqueAdultCount: uniqueAdults.size,
          minorSignalCount: 0,
          piiHitCount: 0,
          code: "PROPOSAL_REJECTED",
          reason: clustered.reason,
        });
        continue;
      }

      proposals.push({
        memoId,
        quarter: input.quarter,
        topic: group.topic,
        city: group.city,
        uniqueAdultCount: uniqueAdults.size,
        minorSignalCount: 0,
        piiFieldCount: 0,
        estimatedAnnualTamUsd: Math.round(totalMonthlyValueUsd * 12),
        regulatoryFootprint: footprint,
        threatModel,
        alternativeDesigns,
        changedPaths,
        proposal: clustered.proposal,
        createdAtMs: nowMs,
      });
    }

    // Deterministic ranking: highest unique adult demand first, then highest TAM, then topic name.
    proposals.sort(
      (a, b) =>
        b.uniqueAdultCount - a.uniqueAdultCount ||
        b.estimatedAnnualTamUsd - a.estimatedAnnualTamUsd ||
        a.topic.localeCompare(b.topic),
    );

    return {
      quarter: input.quarter,
      generatedAtMs: nowMs,
      proposals,
      dropped,
    };
  }
}
