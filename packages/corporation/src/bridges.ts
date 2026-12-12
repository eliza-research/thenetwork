import type { TrajectoryKeyRing } from "../../core/src/trajectory/types.ts";
import type { CitySupplyDemandSignal } from "../../engine/src/engine.ts";
import { ADULT_AGE } from "./age-authority.ts";
import type { AutonomousCorporation } from "./index.ts";
import {
  minClusterWantK,
  type ManagedEvolutionProposal,
} from "./self-evolution.ts";
import type {
  SponsorCategory,
  SponsorCohortCard,
  SponsorVenueTier,
} from "./sponsorship.ts";

export const DEFAULT_SPONSORSHIP_GAP_MIN_K = 5;
export const DEFAULT_EVOLUTION_CLUSTER_MIN_K = minClusterWantK;
const DEFAULT_EVOLUTION_CHANGED_PATHS: readonly string[] = [
  "packages/engine/src/packs/network/vocabulary.ts",
];

export interface SupplyDemandBridgeOptions {
  /** Minimum unmet-intent count in a city to surface a sponsorship cohort opportunity (default: 5). */
  sponsorshipMinGapK?: number;
  /** Minimum unmet-intent cluster size to open a self-evolution discovery proposal (default: 25). */
  evolutionMinClusterK?: number;
  sponsorshipCategory?: SponsorCategory;
  sponsorshipVenueTier?: SponsorVenueTier;
  /** Non-protected default paths attached to routine unmet-demand discovery proposals. */
  defaultChangedPaths?: readonly string[];
}

export interface BridgedSponsorshipOpportunity {
  city: string;
  unmetGap: number;
  activeAdults: number;
  densityTier: CitySupplyDemandSignal["densityTier"];
  status: "created" | "deferred_k_anonymity" | "rejected";
  cohortId?: string;
  code?: string;
  reason?: string;
}

export interface SkippedEvolutionCluster {
  city: string;
  unmetGap: number;
  code: string;
  reason: string;
}

export interface SupplyDemandBridgeResult {
  processedCities: number;
  sponsorshipCohorts: SponsorCohortCard[];
  sponsorshipOpportunities: BridgedSponsorshipOpportunity[];
  skippedSponsorshipGaps: BridgedSponsorshipOpportunity[];
  evolutionProposals: ManagedEvolutionProposal[];
  skippedEvolutionClusters: SkippedEvolutionCluster[];
}

/**
 * Bridges privacy-safe per-city `CitySupplyDemandSignal` output from `@thenetwork/engine`
 * into `@thenetwork/corporation`:
 * - Unmet-demand gaps (`unmatchedIntents + belowThresholdIntents >= 5`) are routed into
 *   `SponsorshipEngine` adult-only cohort opportunities (preserving the formal `k >= 25`
 *   adult cohort anonymity floor; smaller adult pools are surfaced as deferred without
 *   weakening `minSponsorCohortK`).
 * - Larger unmet-demand clusters (`>= 25`) are routed into `SelfEvolutionEngine.clusterDemand`
 *   discovery with prompt-injection fencing and routine non-protected path classification.
 */
export function bridgeSupplyDemandToCorporation(
  supplyDemand: readonly CitySupplyDemandSignal[],
  corp: Pick<AutonomousCorporation, "sponsorship" | "selfEvolution">,
  opts: SupplyDemandBridgeOptions = {},
): SupplyDemandBridgeResult {
  // A non-finite threshold made every `unmetGap >= threshold` comparison false, silently
  // disabling the bridge; fall back to the documented defaults instead.
  const sponsorshipMinGapK = Math.max(1, Math.trunc(
    Number.isFinite(opts.sponsorshipMinGapK) ? opts.sponsorshipMinGapK! : DEFAULT_SPONSORSHIP_GAP_MIN_K));
  const evolutionMinClusterK = Math.max(
    minClusterWantK,
    Math.trunc(Number.isFinite(opts.evolutionMinClusterK) ? opts.evolutionMinClusterK! : DEFAULT_EVOLUTION_CLUSTER_MIN_K),
  );
  const category: SponsorCategory = opts.sponsorshipCategory ?? "SponsorAdultGeneral";
  const venueTier: SponsorVenueTier = opts.sponsorshipVenueTier ?? "VenueAdult18";
  const changedPaths = opts.defaultChangedPaths?.length
    ? [...opts.defaultChangedPaths]
    : [...DEFAULT_EVOLUTION_CHANGED_PATHS];

  const sponsorshipCohorts: SponsorCohortCard[] = [];
  const sponsorshipOpportunities: BridgedSponsorshipOpportunity[] = [];
  const skippedSponsorshipGaps: BridgedSponsorshipOpportunity[] = [];
  const evolutionProposals: ManagedEvolutionProposal[] = [];
  const skippedEvolutionClusters: SkippedEvolutionCluster[] = [];

  // Signals are per-city, but a replayed/merged feed can carry a city twice: split rows
  // (3 + 3 unmet) each missed a threshold of 5, and full duplicates created two cohorts and
  // two evolution proposals for one city. Aggregate by city first (counts sum, the adult
  // pool is the same people so it takes the max, density/fill come from the largest row).
  // Non-finite counts are not evidence of demand and count as zero.
  const count = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);
  const byCity = new Map<string, CitySupplyDemandSignal>();
  for (const signal of supplyDemand) {
    const prev = byCity.get(signal.city);
    if (!prev) {
      byCity.set(signal.city, {
        ...signal,
        unmatchedIntents: count(signal.unmatchedIntents),
        belowThresholdIntents: count(signal.belowThresholdIntents),
        activeAdults: count(signal.activeAdults),
      });
      continue;
    }
    const prevGap = prev.unmatchedIntents + prev.belowThresholdIntents;
    const gap = count(signal.unmatchedIntents) + count(signal.belowThresholdIntents);
    byCity.set(signal.city, {
      ...(gap > prevGap ? signal : prev),
      unmatchedIntents: prev.unmatchedIntents + count(signal.unmatchedIntents),
      belowThresholdIntents: prev.belowThresholdIntents + count(signal.belowThresholdIntents),
      activeAdults: Math.max(prev.activeAdults, count(signal.activeAdults)),
    });
  }
  const aggregated = [...byCity.values()];

  for (const signal of aggregated) {
    const unmatched = signal.unmatchedIntents;
    const belowThreshold = signal.belowThresholdIntents;
    const unmetGap = unmatched + belowThreshold;
    const activeAdults = signal.activeAdults;

    if (unmetGap >= sponsorshipMinGapK) {
      const cohortRes = corp.sponsorship.createCohortCard({
        city: signal.city,
        category,
        venueTier,
        cohortSize: activeAdults,
        minMemberAge: ADULT_AGE,
        summary: `Adult supply-demand gap in ${signal.city}: ${unmetGap} unmet intents across ${activeAdults} active adults (density=${signal.densityTier}, fillRate=${signal.fillRate}).`,
        tags: ["supply_gap", signal.densityTier, signal.city],
      });

      if (cohortRes.ok) {
        sponsorshipCohorts.push(cohortRes.cohort);
        sponsorshipOpportunities.push({
          city: signal.city,
          unmetGap,
          activeAdults,
          densityTier: signal.densityTier,
          status: "created",
          cohortId: cohortRes.cohort.cohortId,
        });
      } else {
        const skipped: BridgedSponsorshipOpportunity = {
          city: signal.city,
          unmetGap,
          activeAdults,
          densityTier: signal.densityTier,
          status: cohortRes.code === "K_ANONYMITY_VIOLATION" ? "deferred_k_anonymity" : "rejected",
          code: cohortRes.code,
          reason: cohortRes.reason,
        };
        sponsorshipOpportunities.push(skipped);
        skippedSponsorshipGaps.push(skipped);
      }
    }

    if (unmetGap >= evolutionMinClusterK) {
      const evoRes = corp.selfEvolution.clusterDemand({
        topic: `Unmet demand cluster in ${signal.city} (${signal.densityTier})`,
        summary: `Aggregated ${unmetGap} unmatched or below-threshold adult intents in ${signal.city} (fillRate=${signal.fillRate}, activeAdults=${activeAdults}).`,
        clusterSize: unmetGap,
        changedPaths,
      });

      if (evoRes.ok) {
        evolutionProposals.push(evoRes.proposal);
      } else {
        skippedEvolutionClusters.push({
          city: signal.city,
          unmetGap,
          code: evoRes.code,
          reason: evoRes.reason,
        });
      }
    }
  }

  return {
    processedCities: aggregated.length,
    sponsorshipCohorts,
    sponsorshipOpportunities,
    skippedSponsorshipGaps,
    evolutionProposals,
    skippedEvolutionClusters,
  };
}

export interface PlatformErasureBridgeOptions {
  /** Optional shared `TrajectoryKeyRing` (e.g. `PgTrajectoryKeyRing`) to guarantee durable tombstone persistence even when no flywheel record was ingested in-process. */
  keyRing?: TrajectoryKeyRing;
  /** Optional resolver returning additional flywheel key IDs bound to `personId`. */
  resolveKeyIds?: (personId: string) => readonly string[];
}

export interface PlatformErasureReceipt {
  personId: string;
  erasedAtMs: number;
  shreddedKeyIds: string[];
  purgedRecords: number;
  keyRingShredded: boolean;
  ageAuthorityBarred: boolean;
}

export interface PlatformErasureBridge {
  /** Hook compatible with `@thenetwork/platform` `Accounts` `onPersonErased` / `AccountHooks.onPersonErased`. */
  onPersonErased: (personId: string) => Promise<void>;
  /** Executes erasure propagation and returns a structured receipt for auditing and tests. */
  erasePerson(personId: string): Promise<PlatformErasureReceipt>;
  isErased(personId: string): boolean;
  listReceipts(): readonly PlatformErasureReceipt[];
}

/**
 * Bridges `@thenetwork/platform` GDPR `Accounts.deleteAll()` erasure callbacks directly into
 * `@thenetwork/corporation`:
 * 1. Crypto-shreds all flywheel keys & encrypted trajectory records for `personId` via
 *    `corp.modelFlywheel.shredKey(...)` (and optional durable `TrajectoryKeyRing.shredPerson(...)`).
 * 2. Records permanent erasure on `corp.ageAuthority` (`barPerson(personId)`) so erased
 *    persons can never re-enter commercial, governance, or model-flywheel flows.
 */
export function createPlatformErasureBridge(
  corp: Pick<AutonomousCorporation, "clock" | "modelFlywheel" | "ageAuthority">,
  opts: PlatformErasureBridgeOptions = {},
): PlatformErasureBridge {
  const erased = new Set<string>();
  const receipts: PlatformErasureReceipt[] = [];

  const erasePerson = async (personId: string): Promise<PlatformErasureReceipt> => {
    const normalizedId = personId.trim();
    const erasedAtMs = corp.clock.now();
    if (!normalizedId) {
      return {
        personId: normalizedId,
        erasedAtMs,
        shreddedKeyIds: [],
        purgedRecords: 0,
        keyRingShredded: false,
        ageAuthorityBarred: false,
      };
    }

    const shreddedKeyIdSet = new Set<string>();
    let purgedRecords = 0;

    const memberShred = await corp.modelFlywheel.shredMember(normalizedId);
    let keyRingShredded = memberShred.ok;
    if (memberShred.ok) {
      for (const k of memberShred.shreddedKeys) {
        shreddedKeyIdSet.add(k.keyId);
      }
      purgedRecords += memberShred.purgedRecords;
    }

    for (const extraId of opts.resolveKeyIds?.(normalizedId) ?? []) {
      const resolvedExtra = extraId && corp.modelFlywheel.getKey(extraId) ? extraId : extraId.trim();
      if (!resolvedExtra || shreddedKeyIdSet.has(resolvedExtra)) continue;
      const res = await corp.modelFlywheel.shredKey(resolvedExtra);
      if (res.ok) {
        shreddedKeyIdSet.add(res.key.keyId);
        purgedRecords += res.purgedRecords;
        keyRingShredded = true;
      }
    }

    if (opts.keyRing) {
      await opts.keyRing.shredPerson(normalizedId);
      keyRingShredded = true;
    }

    const shreddedKeyIds = [...shreddedKeyIdSet];

    // Record erasure permanently on AgeAuthority so erased accounts are barred across all 8 corp engines.
    corp.ageAuthority.barPerson(normalizedId);
    erased.add(normalizedId);

    const receipt: PlatformErasureReceipt = {
      personId: normalizedId,
      erasedAtMs,
      shreddedKeyIds,
      purgedRecords,
      keyRingShredded,
      ageAuthorityBarred: corp.ageAuthority.getRecord(normalizedId)?.barred === true,
    };
    receipts.push(receipt);
    return receipt;
  };

  return {
    onPersonErased: async (personId: string) => {
      await erasePerson(personId);
    },
    erasePerson,
    isErased: (personId: string) => erased.has(personId.trim()),
    listReceipts: () => receipts.map((r) => ({ ...r, shreddedKeyIds: [...r.shreddedKeyIds] })),
  };
}
