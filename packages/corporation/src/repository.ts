import { isDeepStrictEqual } from "node:util";
import type { AutonomousDayReport } from "./index.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { utcDayKey, utcIsoString } from "./age-authority.ts";

export type CorpAppId = "ntwrk" | "slop" | "peon" | "friends" | "shared";
export type CorpDemandAppId = "ntwrk" | "slop" | "friends";
export type CorpVideoAppId = "ntwrk" | "slop" | "peon" | "friends" | "marketing";

export type TreasuryLedgerEntryType =
  | "revenue"
  | "sponsor_deposit"
  | "cost_debit"
  | "compute_payout"
  | "mission_payout"
  | "reserve_transfer"
  | "member_distribution"
  | "refund";

export interface TreasuryLedgerRow {
  id: string;
  city: string;
  appId: CorpAppId;
  entryType: TreasuryLedgerEntryType;
  amountCents: number;
  balanceAfterCents: number;
  currency: "USD" | "USDC";
  idempotencyKey?: string | null;
  referenceId?: string | null;
  metadata: Record<string, unknown>;
  createdAtMs: number;
}

export interface OwnershipUnitRow {
  id: string;
  holderId: string;
  holderKind: "member" | "contributor" | "treasury" | "foundation";
  units: number;
  vestedUnits: number;
  minorExcluded: true;
  reason: string;
  grantedAtMs: number;
  updatedAtMs: number;
}

export interface MemberAssemblyVoteRow {
  id: string;
  proposalId: string;
  voterId: string;
  choice: "for" | "against" | "abstain";
  weightUnits: number;
  minorExcluded: true;
  castAtMs: number;
}

export interface SponsorshipDealRow {
  id: string;
  sponsorName: string;
  city: string;
  appId: CorpAppId;
  status: "draft" | "under_review" | "approved" | "active" | "paused" | "completed" | "rejected" | "cancelled";
  budgetCents: number;
  spentCents: number;
  disclosureRequired: true;
  minorExcluded: true;
  startsAtMs?: number | null;
  endsAtMs?: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DemandOfferRow {
  id: string;
  city: string;
  appId: CorpDemandAppId;
  desireLane: string;
  kSize: number;
  epsilonScaled: number;
  minorExcluded: true;
  offerCents: number;
  status: "open" | "matched" | "fulfilled" | "expired" | "revoked";
  topTags: readonly string[];
  createdAtMs: number;
  expiresAtMs: number;
}

export interface ComputeBatchRow {
  id: string;
  contributorId: string;
  providerKind: "byok_ollama_mlx" | "vllm_cluster" | "cloud_gpu" | "self_hosted";
  modelName: string;
  tokenCount: number;
  toplocDigest: string;
  verified: boolean;
  payoutCents: number;
  minorSafetyRoutingProhibited: true;
  minorExcluded: true;
  status: "submitted" | "verified" | "rejected" | "paid";
  createdAtMs: number;
  verifiedAtMs?: number | null;
}

export interface MissionRow {
  id: string;
  title: string;
  city: string;
  status: "draft" | "active" | "paused" | "completed" | "revoked";
  tier1PayoutCents: 0;
  d7VestPayoutCents: number;
  d14VestPayoutCents: number;
  dailyBoostCapCents: number;
  ftcDisclosureRequired: true;
  minorExcluded: true;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface VideoSessionRow {
  id: string;
  provider: "simli" | "livekit" | "daily" | "custom";
  city: string;
  appId: CorpVideoAppId;
  status: "created" | "active" | "ended" | "failed" | "cancelled";
  durationSeconds: number;
  costCents: number;
  aiDisclosureShown: true;
  minorExcluded: true;
  createdAtMs: number;
  endedAtMs?: number | null;
}

export interface EvolutionProposalRow {
  id: string;
  title: string;
  proposerId: string;
  proposalKind: "parameter" | "policy" | "budget" | "model_routing" | "governance";
  status: "draft" | "voting" | "approved" | "rejected" | "applied" | "rolled_back";
  invariantCheckPassed: boolean;
  touchesMinorSafety: false;
  minorExcluded: true;
  specRef?: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface FlywheelExportRow {
  id: string;
  city: string;
  appId: CorpAppId;
  datasetKind: "sft" | "dpo" | "eval" | "ranking";
  kSize: number;
  epsilonScaled: number;
  rowCount: number;
  piiScrubbed: true;
  minorExcluded: true;
  objectKey: string;
  createdAtMs: number;
}

export type CostCategory =
  | "llm"
  | "review_judge"
  | "video_avatar"
  | "compute"
  | "messaging_sms"
  | "messaging_whatsapp"
  | "messaging_imessage"
  | "messaging_email"
  | "messaging_telegram"
  | "total";

export interface CostPerMauDailyRow {
  /** YYYY-MM-DD UTC date string. */
  day: string;
  appId: CorpAppId;
  city: string;
  costCategory: CostCategory;
  activeMau: number;
  totalCostMicros: number;
  costPerMauMicros: number;
  throttleMode: "normal" | "conserve" | "critical";
  updatedAtMs: number;
}

interface DayReceipt {
  inputHash: string;
  report: AutonomousDayReport;
}

type RunDay = (repository: CorpRepository, openingCash?: number) => Promise<AutonomousDayReport>;

function replayDay(receipt: DayReceipt, inputHash: string): AutonomousDayReport {
  if (receipt.inputHash !== inputHash) throw new Error("Day ID already has different input");
  return { ...receipt.report };
}

export interface CorpRepositorySnapshot {
  dayReceipts?: DayReceipt[];
  version: 1;
  treasuryLedger: TreasuryLedgerRow[];
  ownershipUnits: OwnershipUnitRow[];
  memberAssemblyVotes: MemberAssemblyVoteRow[];
  sponsorshipDeals: SponsorshipDealRow[];
  demandOffers: DemandOfferRow[];
  computeBatches: ComputeBatchRow[];
  missions: MissionRow[];
  videoSessions: VideoSessionRow[];
  evolutionProposals: EvolutionProposalRow[];
  flywheelExports: FlywheelExportRow[];
  costPerMauDaily: CostPerMauDailyRow[];
}

export interface CorpRepository {
  settleDay(dayId: string, inputHash: string, run: RunDay): Promise<AutonomousDayReport>;
  insertTreasuryLedger(row: TreasuryLedgerRow): Promise<void>;
  listTreasuryLedger(city?: string): Promise<TreasuryLedgerRow[]>;

  upsertOwnershipUnit(row: OwnershipUnitRow): Promise<void>;
  listOwnershipUnits(holderId?: string): Promise<OwnershipUnitRow[]>;

  insertAssemblyVote(row: MemberAssemblyVoteRow): Promise<void>;
  listAssemblyVotes(proposalId?: string): Promise<MemberAssemblyVoteRow[]>;

  upsertSponsorshipDeal(row: SponsorshipDealRow): Promise<void>;
  listSponsorshipDeals(city?: string): Promise<SponsorshipDealRow[]>;

  upsertDemandOffer(row: DemandOfferRow): Promise<void>;
  listDemandOffers(city?: string): Promise<DemandOfferRow[]>;

  upsertComputeBatch(row: ComputeBatchRow): Promise<void>;
  listComputeBatches(contributorId?: string): Promise<ComputeBatchRow[]>;

  upsertMission(row: MissionRow): Promise<void>;
  listMissions(city?: string): Promise<MissionRow[]>;

  upsertVideoSession(row: VideoSessionRow): Promise<void>;
  listVideoSessions(city?: string): Promise<VideoSessionRow[]>;

  upsertEvolutionProposal(row: EvolutionProposalRow): Promise<void>;
  listEvolutionProposals(): Promise<EvolutionProposalRow[]>;

  insertFlywheelExport(row: FlywheelExportRow): Promise<void>;
  listFlywheelExports(): Promise<FlywheelExportRow[]>;

  upsertCostPerMauDaily(row: CostPerMauDailyRow): Promise<void>;
  listCostPerMauDaily(day?: string): Promise<CostPerMauDailyRow[]>;

  snapshot(): Promise<CorpRepositorySnapshot>;
  restore(snapshot: CorpRepositorySnapshot): Promise<void>;
}

function assertCheck(cond: boolean, message: string): void {
  if (!cond) {
    throw new Error(`CorpRepository constraint violation: ${message}`);
  }
}

function isFiniteTruncAtLeast(value: number, min: number): boolean {
  // Cents, units and counts are whole: a fractional 10.5c stored in memory while the PG
  // adapter truncates it to 10 made the two repositories disagree on the same row.
  return Number.isSafeInteger(value) && value >= min;
}

function isFiniteEpsilonScaled(value: number): boolean {
  return isFiniteTruncAtLeast(value, 1) && value <= 200;
}

function assemblyVoteKey(proposalId: string, voterId: string): string {
  return JSON.stringify([proposalId, voterId]);
}

function costPerMauKey(r: Pick<CostPerMauDailyRow, "day" | "appId" | "city" | "costCategory">): string {
  return JSON.stringify([r.day, r.appId, r.city, r.costCategory]);
}

export class MemoryCorpRepository implements CorpRepository {
  private receipts = new Map<string, DayReceipt>();
  private dayTail = Promise.resolve();
  private cash?: number;

  settleDay(dayId: string, inputHash: string, run: RunDay): Promise<AutonomousDayReport> {
    const result = this.dayTail.then(async () => {
      const existing = this.receipts.get(dayId);
      if (existing) return replayDay(existing, inputHash);
      const report = await run(this, this.cash);
      this.receipts.set(dayId, { inputHash, report: { ...report } });
      this.cash = report.treasuryCashCents;
      return report;
    });
    this.dayTail = result.then(() => {}, () => {});
    return result;
  }

  private treasuryLedger = new Map<string, TreasuryLedgerRow>();
  private treasuryIdempotency = new Set<string>();
  private ownershipUnits = new Map<string, OwnershipUnitRow>();
  private memberAssemblyVotes = new Map<string, MemberAssemblyVoteRow>();
  private voteKeys = new Set<string>();
  private sponsorshipDeals = new Map<string, SponsorshipDealRow>();
  private demandOffers = new Map<string, DemandOfferRow>();
  private computeBatches = new Map<string, ComputeBatchRow>();
  private missions = new Map<string, MissionRow>();
  private videoSessions = new Map<string, VideoSessionRow>();
  private evolutionProposals = new Map<string, EvolutionProposalRow>();
  private flywheelExports = new Map<string, FlywheelExportRow>();
  private costPerMauDaily = new Map<string, CostPerMauDailyRow>();

  async insertTreasuryLedger(row: TreasuryLedgerRow): Promise<void> {
    assertCheck(Number.isSafeInteger(row.amountCents), "treasury_ledger.amount_cents must be a whole number of cents");
    assertCheck(
      isFiniteTruncAtLeast(row.balanceAfterCents, 0),
      "treasury_ledger.balance_after_cents must be >= 0",
    );
    if (this.treasuryLedger.has(row.id)) return;
    if (row.idempotencyKey != null && this.treasuryIdempotency.has(row.idempotencyKey)) {
      return;
    }
    if (row.idempotencyKey != null) {
      this.treasuryIdempotency.add(row.idempotencyKey);
    }
    this.treasuryLedger.set(row.id, { ...row, metadata: { ...row.metadata } });
  }

  async listTreasuryLedger(city?: string): Promise<TreasuryLedgerRow[]> {
    const all = [...this.treasuryLedger.values()].map((r) => ({ ...r, metadata: { ...r.metadata } }));
    return (city ? all.filter((r) => r.city === city) : all).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  async upsertOwnershipUnit(row: OwnershipUnitRow): Promise<void> {
    assertCheck(isFiniteTruncAtLeast(row.units, 1), "ownership_units.units must be > 0");
    assertCheck(
      isFiniteTruncAtLeast(row.vestedUnits, 0) &&
        row.vestedUnits <= row.units &&
        Math.trunc(row.vestedUnits) <= Math.trunc(row.units),
      "ownership_units.vested_units out of range",
    );
    assertCheck(row.minorExcluded === true, "ownership_units.minor_excluded must be true");
    this.ownershipUnits.set(row.id, { ...row });
  }

  async listOwnershipUnits(holderId?: string): Promise<OwnershipUnitRow[]> {
    const all = [...this.ownershipUnits.values()].map((r) => ({ ...r }));
    return holderId ? all.filter((r) => r.holderId === holderId) : all;
  }

  async insertAssemblyVote(row: MemberAssemblyVoteRow): Promise<void> {
    assertCheck(isFiniteTruncAtLeast(row.weightUnits, 1), "member_assembly_votes.weight_units must be >= 1");
    assertCheck(row.minorExcluded === true, "member_assembly_votes.minor_excluded must be true");
    const uniqueKey = assemblyVoteKey(row.proposalId, row.voterId);
    assertCheck(!this.voteKeys.has(uniqueKey), `duplicate vote for (${row.proposalId}, ${row.voterId})`);
    assertCheck(!this.memberAssemblyVotes.has(row.id), `duplicate vote id '${row.id}'`);
    this.voteKeys.add(uniqueKey);
    this.memberAssemblyVotes.set(row.id, { ...row });
  }

  async listAssemblyVotes(proposalId?: string): Promise<MemberAssemblyVoteRow[]> {
    const all = [...this.memberAssemblyVotes.values()].map((r) => ({ ...r }));
    return (proposalId ? all.filter((r) => r.proposalId === proposalId) : all).sort((a, b) => b.castAtMs - a.castAtMs);
  }

  async upsertSponsorshipDeal(row: SponsorshipDealRow): Promise<void> {
    assertCheck(isFiniteTruncAtLeast(row.budgetCents, 1), "sponsorship_deals.budget_cents must be > 0");
    assertCheck(
      isFiniteTruncAtLeast(row.spentCents, 0) &&
        row.spentCents <= row.budgetCents &&
        Math.trunc(row.spentCents) <= Math.trunc(row.budgetCents),
      "sponsorship_deals.spent_cents out of range",
    );
    assertCheck(row.disclosureRequired === true, "sponsorship_deals.disclosure_required must be true");
    assertCheck(row.minorExcluded === true, "sponsorship_deals.minor_excluded must be true");
    this.sponsorshipDeals.set(row.id, { ...row });
  }

  async listSponsorshipDeals(city?: string): Promise<SponsorshipDealRow[]> {
    const all = [...this.sponsorshipDeals.values()].map((r) => ({ ...r }));
    return city ? all.filter((r) => r.city === city) : all;
  }

  async upsertDemandOffer(row: DemandOfferRow): Promise<void> {
    assertCheck(isFiniteTruncAtLeast(row.kSize, 25), "demand_offers.k_size must be >= 25");
    assertCheck(isFiniteEpsilonScaled(row.epsilonScaled), "demand_offers.epsilon_scaled must be in (0, 200]");
    assertCheck(row.minorExcluded === true, "demand_offers.minor_excluded must be true");
    assertCheck(isFiniteTruncAtLeast(row.offerCents, 0), "demand_offers.offer_cents must be >= 0");
    this.demandOffers.set(row.id, { ...row, topTags: [...row.topTags] });
  }

  async listDemandOffers(city?: string): Promise<DemandOfferRow[]> {
    const all = [...this.demandOffers.values()].map((r) => ({ ...r, topTags: [...r.topTags] }));
    return city ? all.filter((r) => r.city === city) : all;
  }

  async upsertComputeBatch(row: ComputeBatchRow): Promise<void> {
    assertCheck(isFiniteTruncAtLeast(row.tokenCount, 1), "compute_batches.token_count must be > 0");
    assertCheck(isFiniteTruncAtLeast(row.payoutCents, 0), "compute_batches.payout_cents must be >= 0");
    assertCheck(row.minorSafetyRoutingProhibited === true, "compute_batches.minor_safety_routing_prohibited must be true");
    assertCheck(row.minorExcluded === true, "compute_batches.minor_excluded must be true");
    this.computeBatches.set(row.id, { ...row });
  }

  async listComputeBatches(contributorId?: string): Promise<ComputeBatchRow[]> {
    const all = [...this.computeBatches.values()].map((r) => ({ ...r }));
    return (contributorId ? all.filter((r) => r.contributorId === contributorId) : all).sort(
      (a, b) => b.createdAtMs - a.createdAtMs,
    );
  }

  async upsertMission(row: MissionRow): Promise<void> {
    assertCheck(row.tier1PayoutCents === 0, "missions.tier1_payout_cents must be 0");
    assertCheck(
      isFiniteTruncAtLeast(row.d7VestPayoutCents, 0) && isFiniteTruncAtLeast(row.d14VestPayoutCents, 0),
      "missions vest payouts must be >= 0",
    );
    assertCheck(
      isFiniteTruncAtLeast(row.dailyBoostCapCents, 0),
      "missions.daily_boost_cap_cents must be >= 0",
    );
    assertCheck(row.ftcDisclosureRequired === true, "missions.ftc_disclosure_required must be true");
    assertCheck(row.minorExcluded === true, "missions.minor_excluded must be true");
    this.missions.set(row.id, { ...row });
  }

  async listMissions(city?: string): Promise<MissionRow[]> {
    const all = [...this.missions.values()].map((r) => ({ ...r }));
    return city ? all.filter((r) => r.city === city) : all;
  }

  async upsertVideoSession(row: VideoSessionRow): Promise<void> {
    assertCheck(
      isFiniteTruncAtLeast(row.durationSeconds, 0) && isFiniteTruncAtLeast(row.costCents, 0),
      "video_sessions duration/cost must be >= 0",
    );
    assertCheck(row.aiDisclosureShown === true, "video_sessions.ai_disclosure_shown must be true");
    assertCheck(row.minorExcluded === true, "video_sessions.minor_excluded must be true");
    this.videoSessions.set(row.id, { ...row });
  }

  async listVideoSessions(city?: string): Promise<VideoSessionRow[]> {
    const all = [...this.videoSessions.values()].map((r) => ({ ...r }));
    return (city ? all.filter((r) => r.city === city) : all).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  async upsertEvolutionProposal(row: EvolutionProposalRow): Promise<void> {
    assertCheck(row.touchesMinorSafety === false, "evolution_proposals.touches_minor_safety must be false");
    assertCheck(row.minorExcluded === true, "evolution_proposals.minor_excluded must be true");
    this.evolutionProposals.set(row.id, { ...row });
  }

  async listEvolutionProposals(): Promise<EvolutionProposalRow[]> {
    return [...this.evolutionProposals.values()].map((r) => ({ ...r })).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  async insertFlywheelExport(row: FlywheelExportRow): Promise<void> {
    assertCheck(isFiniteTruncAtLeast(row.kSize, 25), "flywheel_exports.k_size must be >= 25");
    assertCheck(isFiniteEpsilonScaled(row.epsilonScaled), "flywheel_exports.epsilon_scaled must be in (0, 200]");
    assertCheck(isFiniteTruncAtLeast(row.rowCount, 0), "flywheel_exports.row_count must be >= 0");
    assertCheck(row.piiScrubbed === true, "flywheel_exports.pii_scrubbed must be true");
    assertCheck(row.minorExcluded === true, "flywheel_exports.minor_excluded must be true");
    if (this.flywheelExports.has(row.id)) return;
    this.flywheelExports.set(row.id, { ...row });
  }

  async listFlywheelExports(): Promise<FlywheelExportRow[]> {
    return [...this.flywheelExports.values()].map((r) => ({ ...r })).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  async upsertCostPerMauDaily(row: CostPerMauDailyRow): Promise<void> {
    assertCheck(isFiniteTruncAtLeast(row.activeMau, 1), "cost_per_mau_daily.active_mau must be >= 1");
    assertCheck(
      isFiniteTruncAtLeast(row.totalCostMicros, 0) && isFiniteTruncAtLeast(row.costPerMauMicros, 0),
      "cost_per_mau_daily micros must be >= 0",
    );
    this.costPerMauDaily.set(costPerMauKey(row), { ...row });
  }

  async listCostPerMauDaily(day?: string): Promise<CostPerMauDailyRow[]> {
    const all = [...this.costPerMauDaily.values()].map((r) => ({ ...r }));
    return day ? all.filter((r) => r.day === day) : all;
  }

  async snapshot(): Promise<CorpRepositorySnapshot> {
    return {
      version: 1,
      dayReceipts: structuredClone([...this.receipts.values()]),
      treasuryLedger: await this.listTreasuryLedger(),
      ownershipUnits: await this.listOwnershipUnits(),
      memberAssemblyVotes: await this.listAssemblyVotes(),
      sponsorshipDeals: await this.listSponsorshipDeals(),
      demandOffers: await this.listDemandOffers(),
      computeBatches: await this.listComputeBatches(),
      missions: await this.listMissions(),
      videoSessions: await this.listVideoSessions(),
      evolutionProposals: await this.listEvolutionProposals(),
      flywheelExports: await this.listFlywheelExports(),
      costPerMauDaily: await this.listCostPerMauDaily(),
    };
  }

  async restore(snap: CorpRepositorySnapshot): Promise<void> {
    if (snap.version !== 1) throw new Error("Unsupported corporation snapshot");
    const staged = new MemoryCorpRepository();
    for (const r of snap.treasuryLedger) await staged.insertTreasuryLedger(r);
    for (const r of snap.ownershipUnits) await staged.upsertOwnershipUnit(r);
    for (const r of snap.memberAssemblyVotes) await staged.insertAssemblyVote(r);
    for (const r of snap.sponsorshipDeals) await staged.upsertSponsorshipDeal(r);
    for (const r of snap.demandOffers) await staged.upsertDemandOffer(r);
    for (const r of snap.computeBatches) await staged.upsertComputeBatch(r);
    for (const r of snap.missions) await staged.upsertMission(r);
    for (const r of snap.videoSessions) await staged.upsertVideoSession(r);
    for (const r of snap.evolutionProposals) await staged.upsertEvolutionProposal(r);
    for (const r of snap.flywheelExports) await staged.insertFlywheelExport(r);
    for (const r of snap.costPerMauDaily) await staged.upsertCostPerMauDaily(r);
    for (const { inputHash, report } of snap.dayReceipts ?? []) {
      assertCheck(!staged.receipts.has(report.dayId), "duplicate day receipt");
      staged.receipts.set(report.dayId, { inputHash, report: { ...report } });
      staged.cash = report.treasuryCashCents;
    }
    this.receipts = staged.receipts;
    this.cash = staged.cash;

    this.treasuryLedger = staged.treasuryLedger;
    this.treasuryIdempotency = staged.treasuryIdempotency;
    this.ownershipUnits = staged.ownershipUnits;
    this.memberAssemblyVotes = staged.memberAssemblyVotes;
    this.voteKeys = staged.voteKeys;
    this.sponsorshipDeals = staged.sponsorshipDeals;
    this.demandOffers = staged.demandOffers;
    this.computeBatches = staged.computeBatches;
    this.missions = staged.missions;
    this.videoSessions = staged.videoSessions;
    this.evolutionProposals = staged.evolutionProposals;
    this.flywheelExports = staged.flywheelExports;
    this.costPerMauDaily = staged.costPerMauDaily;
  }
}

export function createMemoryCorpRepository(): MemoryCorpRepository {
  return new MemoryCorpRepository();
}

function parseEpochMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return 0;
}

function formatDayValue(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date) return utcDayKey(value.getTime());
  return "1970-01-01";
}

/**
 * Production PostgreSQL adapter matching migration `0130_corporation_and_hardening.sql`
 * across all 11 `corp.*` tables (8 domain ledgers + ownership + assembly + `cost_per_mau_daily`).
 */
export function createPgCorpRepository(sql: SQL): CorpRepository {
  return postgresRepository(sql, false);
}

function postgresRepository(sql: SQL, inTransaction: boolean): CorpRepository {
  const repo: CorpRepository = {
    async settleDay(dayId, inputHash, run) {
      return sql.begin(async tx => {
        await tx`lock table corp.day_receipts in share row exclusive mode`;
        const [existing] = await tx<DayReceipt[]>`select input_hash as "inputHash", report
          from corp.day_receipts where day_id = ${dayId}`;
        if (existing) return replayDay(existing, inputHash);
        const [last] = await tx<{ revision: string; report: AutonomousDayReport }[]>`
          select revision, report from corp.day_receipts order by revision desc limit 1`;
        const report = await run(postgresRepository(tx, true), last?.report.treasuryCashCents);
        await tx`insert into corp.day_receipts (day_id, revision, input_hash, report)
          values (${dayId}, ${Number(last?.revision ?? 0) + 1}, ${inputHash}, ${report}::jsonb)`;
        return report;
      });
    },
    async insertTreasuryLedger(row) {
      assertCheck(Number.isSafeInteger(row.amountCents), "treasury_ledger.amount_cents must be a whole number of cents");
      assertCheck(isFiniteTruncAtLeast(row.balanceAfterCents, 0), "treasury_ledger.balance_after_cents must be >= 0");
      await sql`
        insert into corp.treasury_ledger (
          id, city, app_id, entry_type, amount_cents, balance_after_cents,
          currency, idempotency_key, reference_id, metadata, created_at
        ) values (
          ${row.id}, ${row.city}, ${row.appId}, ${row.entryType}, ${Math.trunc(row.amountCents)},
          ${Math.trunc(row.balanceAfterCents)}, ${row.currency}, ${row.idempotencyKey ?? null},
          ${row.referenceId ?? null}, ${JSON.stringify(row.metadata)}::jsonb, ${utcIsoString(row.createdAtMs)}::timestamptz
        )
        on conflict do nothing
      `;
    },

    async listTreasuryLedger(city) {
      const rows = city
        ? await sql<Record<string, unknown>[]>`
            select * from corp.treasury_ledger where city = ${city} order by created_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.treasury_ledger order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        city: String(r.city),
        appId: String(r.app_id) as CorpAppId,
        entryType: String(r.entry_type) as TreasuryLedgerEntryType,
        amountCents: Number(r.amount_cents),
        balanceAfterCents: Number(r.balance_after_cents),
        currency: String(r.currency) as "USD" | "USDC",
        idempotencyKey: r.idempotency_key == null ? null : String(r.idempotency_key),
        referenceId: r.reference_id == null ? null : String(r.reference_id),
        metadata: (typeof r.metadata === "object" && r.metadata !== null ? r.metadata : {}) as Record<string, unknown>,
        createdAtMs: parseEpochMs(r.created_at),
      }));
    },

    async upsertOwnershipUnit(row) {
      assertCheck(row.minorExcluded === true, "ownership_units.minor_excluded must be true");
      await sql`
        insert into corp.ownership_units (
          id, holder_id, holder_kind, units, vested_units, minor_excluded, reason, granted_at, updated_at
        ) values (
          ${row.id}, ${row.holderId}, ${row.holderKind}, ${Math.trunc(row.units)},
          ${Math.trunc(row.vestedUnits)}, true, ${row.reason},
          ${utcIsoString(row.grantedAtMs)}::timestamptz, ${utcIsoString(row.updatedAtMs)}::timestamptz
        )
        on conflict (id) do update set
          units = excluded.units,
          vested_units = excluded.vested_units,
          reason = excluded.reason,
          updated_at = excluded.updated_at
      `;
    },

    async listOwnershipUnits(holderId) {
      const rows = holderId
        ? await sql<Record<string, unknown>[]>`
            select * from corp.ownership_units where holder_id = ${holderId} order by granted_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.ownership_units order by granted_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        holderId: String(r.holder_id),
        holderKind: String(r.holder_kind) as OwnershipUnitRow["holderKind"],
        units: Number(r.units),
        vestedUnits: Number(r.vested_units),
        minorExcluded: true,
        reason: String(r.reason),
        grantedAtMs: parseEpochMs(r.granted_at),
        updatedAtMs: parseEpochMs(r.updated_at),
      }));
    },

    async insertAssemblyVote(row) {
      assertCheck(row.minorExcluded === true, "member_assembly_votes.minor_excluded must be true");
      await sql`
        insert into corp.member_assembly_votes (
          id, proposal_id, voter_id, choice, weight_units, minor_excluded, cast_at
        ) values (
          ${row.id}, ${row.proposalId}, ${row.voterId}, ${row.choice},
          ${Math.trunc(row.weightUnits)}, true, ${utcIsoString(row.castAtMs)}::timestamptz
        )
        on conflict do nothing
      `;
    },

    async listAssemblyVotes(proposalId) {
      const rows = proposalId
        ? await sql<Record<string, unknown>[]>`
            select * from corp.member_assembly_votes where proposal_id = ${proposalId} order by cast_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.member_assembly_votes order by cast_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        proposalId: String(r.proposal_id),
        voterId: String(r.voter_id),
        choice: String(r.choice) as MemberAssemblyVoteRow["choice"],
        weightUnits: Number(r.weight_units),
        minorExcluded: true,
        castAtMs: parseEpochMs(r.cast_at),
      }));
    },

    async upsertSponsorshipDeal(row) {
      assertCheck(row.disclosureRequired === true && row.minorExcluded === true, "sponsorship deal invariants");
      await sql`
        insert into corp.sponsorship_deals (
          id, sponsor_name, city, app_id, status, budget_cents, spent_cents,
          disclosure_required, minor_excluded, starts_at, ends_at, created_at, updated_at
        ) values (
          ${row.id}, ${row.sponsorName}, ${row.city}, ${row.appId}, ${row.status},
          ${Math.trunc(row.budgetCents)}, ${Math.trunc(row.spentCents)}, true, true,
          ${row.startsAtMs != null ? utcIsoString(row.startsAtMs) : null}::timestamptz,
          ${row.endsAtMs != null ? utcIsoString(row.endsAtMs) : null}::timestamptz,
          ${utcIsoString(row.createdAtMs)}::timestamptz, ${utcIsoString(row.updatedAtMs)}::timestamptz
        )
        on conflict (id) do update set
          status = excluded.status,
          budget_cents = excluded.budget_cents,
          spent_cents = excluded.spent_cents,
          starts_at = excluded.starts_at,
          ends_at = excluded.ends_at,
          updated_at = excluded.updated_at
      `;
    },

    async listSponsorshipDeals(city) {
      const rows = city
        ? await sql<Record<string, unknown>[]>`
            select * from corp.sponsorship_deals where city = ${city} order by created_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.sponsorship_deals order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        sponsorName: String(r.sponsor_name),
        city: String(r.city),
        appId: String(r.app_id) as CorpAppId,
        status: String(r.status) as SponsorshipDealRow["status"],
        budgetCents: Number(r.budget_cents),
        spentCents: Number(r.spent_cents),
        disclosureRequired: true,
        minorExcluded: true,
        startsAtMs: r.starts_at == null ? null : parseEpochMs(r.starts_at),
        endsAtMs: r.ends_at == null ? null : parseEpochMs(r.ends_at),
        createdAtMs: parseEpochMs(r.created_at),
        updatedAtMs: parseEpochMs(r.updated_at),
      }));
    },

    async upsertDemandOffer(row) {
      assertCheck(isFiniteTruncAtLeast(row.kSize, 25) && row.minorExcluded === true, "demand_offers invariants");
      await sql`
        insert into corp.demand_offers (
          id, city, app_id, desire_lane, k_size, epsilon_scaled, minor_excluded,
          offer_cents, status, top_tags, created_at, expires_at
        ) values (
          ${row.id}, ${row.city}, ${row.appId}, ${row.desireLane}, ${Math.trunc(row.kSize)},
          ${Math.trunc(row.epsilonScaled)}, true, ${Math.trunc(row.offerCents)}, ${row.status},
          ${sql.array([...row.topTags], "text")},
          ${utcIsoString(row.createdAtMs)}::timestamptz, ${utcIsoString(row.expiresAtMs)}::timestamptz
        )
        on conflict (id) do update set
          status = excluded.status,
          offer_cents = excluded.offer_cents,
          top_tags = excluded.top_tags
      `;
    },

    async listDemandOffers(city) {
      const rows = city
        ? await sql<Record<string, unknown>[]>`
            select * from corp.demand_offers where city = ${city} order by created_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.demand_offers order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        city: String(r.city),
        appId: String(r.app_id) as CorpDemandAppId,
        desireLane: String(r.desire_lane),
        kSize: Number(r.k_size),
        epsilonScaled: Number(r.epsilon_scaled),
        minorExcluded: true,
        offerCents: Number(r.offer_cents),
        status: String(r.status) as DemandOfferRow["status"],
        topTags: Array.isArray(r.top_tags) ? r.top_tags.map(String) : [],
        createdAtMs: parseEpochMs(r.created_at),
        expiresAtMs: parseEpochMs(r.expires_at),
      }));
    },

    async upsertComputeBatch(row) {
      assertCheck(row.minorExcluded === true && row.minorSafetyRoutingProhibited === true, "compute_batches invariants");
      await sql`
        insert into corp.compute_batches (
          id, contributor_id, provider_kind, model_name, token_count, toploc_digest,
          verified, payout_cents, minor_safety_routing_prohibited, minor_excluded,
          status, created_at, verified_at
        ) values (
          ${row.id}, ${row.contributorId}, ${row.providerKind}, ${row.modelName},
          ${Math.trunc(row.tokenCount)}, ${row.toplocDigest}, ${row.verified},
          ${Math.trunc(row.payoutCents)}, true, true, ${row.status},
          ${utcIsoString(row.createdAtMs)}::timestamptz,
          ${row.verifiedAtMs != null ? utcIsoString(row.verifiedAtMs) : null}::timestamptz
        )
        on conflict (id) do update set
          verified = excluded.verified,
          payout_cents = excluded.payout_cents,
          status = excluded.status,
          verified_at = excluded.verified_at
      `;
    },

    async listComputeBatches(contributorId) {
      const rows = contributorId
        ? await sql<Record<string, unknown>[]>`
            select * from corp.compute_batches where contributor_id = ${contributorId} order by created_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.compute_batches order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        contributorId: String(r.contributor_id),
        providerKind: String(r.provider_kind) as ComputeBatchRow["providerKind"],
        modelName: String(r.model_name),
        tokenCount: Number(r.token_count),
        toplocDigest: String(r.toploc_digest),
        verified: Boolean(r.verified),
        payoutCents: Number(r.payout_cents),
        minorSafetyRoutingProhibited: true,
        minorExcluded: true,
        status: String(r.status) as ComputeBatchRow["status"],
        createdAtMs: parseEpochMs(r.created_at),
        verifiedAtMs: r.verified_at == null ? null : parseEpochMs(r.verified_at),
      }));
    },

    async upsertMission(row) {
      assertCheck(row.tier1PayoutCents === 0 && row.ftcDisclosureRequired === true && row.minorExcluded === true, "missions invariants");
      await sql`
        insert into corp.missions (
          id, title, city, status, tier1_payout_cents, d7_vest_payout_cents,
          d14_vest_payout_cents, daily_boost_cap_cents, ftc_disclosure_required,
          minor_excluded, created_at, updated_at
        ) values (
          ${row.id}, ${row.title}, ${row.city}, ${row.status}, 0,
          ${Math.trunc(row.d7VestPayoutCents)}, ${Math.trunc(row.d14VestPayoutCents)},
          ${Math.trunc(row.dailyBoostCapCents)}, true, true,
          ${utcIsoString(row.createdAtMs)}::timestamptz, ${utcIsoString(row.updatedAtMs)}::timestamptz
        )
        on conflict (id) do update set
          status = excluded.status,
          d7_vest_payout_cents = excluded.d7_vest_payout_cents,
          d14_vest_payout_cents = excluded.d14_vest_payout_cents,
          daily_boost_cap_cents = excluded.daily_boost_cap_cents,
          updated_at = excluded.updated_at
      `;
    },

    async listMissions(city) {
      const rows = city
        ? await sql<Record<string, unknown>[]>`
            select * from corp.missions where city = ${city} order by created_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.missions order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        title: String(r.title),
        city: String(r.city),
        status: String(r.status) as MissionRow["status"],
        tier1PayoutCents: 0,
        d7VestPayoutCents: Number(r.d7_vest_payout_cents),
        d14VestPayoutCents: Number(r.d14_vest_payout_cents),
        dailyBoostCapCents: Number(r.daily_boost_cap_cents),
        ftcDisclosureRequired: true,
        minorExcluded: true,
        createdAtMs: parseEpochMs(r.created_at),
        updatedAtMs: parseEpochMs(r.updated_at),
      }));
    },

    async upsertVideoSession(row) {
      assertCheck(row.aiDisclosureShown === true && row.minorExcluded === true, "video_sessions invariants");
      await sql`
        insert into corp.video_sessions (
          id, provider, city, app_id, status, duration_seconds, cost_cents,
          ai_disclosure_shown, minor_excluded, created_at, ended_at
        ) values (
          ${row.id}, ${row.provider}, ${row.city}, ${row.appId}, ${row.status},
          ${Math.trunc(row.durationSeconds)}, ${Math.trunc(row.costCents)}, true, true,
          ${utcIsoString(row.createdAtMs)}::timestamptz,
          ${row.endedAtMs != null ? utcIsoString(row.endedAtMs) : null}::timestamptz
        )
        on conflict (id) do update set
          status = excluded.status,
          duration_seconds = excluded.duration_seconds,
          cost_cents = excluded.cost_cents,
          ended_at = excluded.ended_at
      `;
    },

    async listVideoSessions(city) {
      const rows = city
        ? await sql<Record<string, unknown>[]>`
            select * from corp.video_sessions where city = ${city} order by created_at desc`
        : await sql<Record<string, unknown>[]>`
            select * from corp.video_sessions order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        provider: String(r.provider) as VideoSessionRow["provider"],
        city: String(r.city),
        appId: String(r.app_id) as CorpVideoAppId,
        status: String(r.status) as VideoSessionRow["status"],
        durationSeconds: Number(r.duration_seconds),
        costCents: Number(r.cost_cents),
        aiDisclosureShown: true,
        minorExcluded: true,
        createdAtMs: parseEpochMs(r.created_at),
        endedAtMs: r.ended_at == null ? null : parseEpochMs(r.ended_at),
      }));
    },

    async upsertEvolutionProposal(row) {
      assertCheck(row.touchesMinorSafety === false && row.minorExcluded === true, "evolution_proposals invariants");
      await sql`
        insert into corp.evolution_proposals (
          id, title, proposer_id, proposal_kind, status, invariant_check_passed,
          touches_minor_safety, minor_excluded, spec_ref, created_at, updated_at
        ) values (
          ${row.id}, ${row.title}, ${row.proposerId}, ${row.proposalKind}, ${row.status},
          ${row.invariantCheckPassed}, false, true, ${row.specRef ?? null},
          ${utcIsoString(row.createdAtMs)}::timestamptz, ${utcIsoString(row.updatedAtMs)}::timestamptz
        )
        on conflict (id) do update set
          status = excluded.status,
          invariant_check_passed = excluded.invariant_check_passed,
          spec_ref = excluded.spec_ref,
          updated_at = excluded.updated_at
      `;
    },

    async listEvolutionProposals() {
      const rows = await sql<Record<string, unknown>[]>`
        select * from corp.evolution_proposals order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        title: String(r.title),
        proposerId: String(r.proposer_id),
        proposalKind: String(r.proposal_kind) as EvolutionProposalRow["proposalKind"],
        status: String(r.status) as EvolutionProposalRow["status"],
        invariantCheckPassed: Boolean(r.invariant_check_passed),
        touchesMinorSafety: false,
        minorExcluded: true,
        specRef: r.spec_ref == null ? null : String(r.spec_ref),
        createdAtMs: parseEpochMs(r.created_at),
        updatedAtMs: parseEpochMs(r.updated_at),
      }));
    },

    async insertFlywheelExport(row) {
      assertCheck(isFiniteTruncAtLeast(row.kSize, 25) && row.piiScrubbed === true && row.minorExcluded === true, "flywheel_exports invariants");
      await sql`
        insert into corp.flywheel_exports (
          id, city, app_id, dataset_kind, k_size, epsilon_scaled, row_count,
          pii_scrubbed, minor_excluded, object_key, created_at
        ) values (
          ${row.id}, ${row.city}, ${row.appId}, ${row.datasetKind}, ${Math.trunc(row.kSize)},
          ${Math.trunc(row.epsilonScaled)}, ${Math.trunc(row.rowCount)}, true, true,
          ${row.objectKey}, ${utcIsoString(row.createdAtMs)}::timestamptz
        )
        on conflict (id) do nothing
      `;
    },

    async listFlywheelExports() {
      const rows = await sql<Record<string, unknown>[]>`
        select * from corp.flywheel_exports order by created_at desc`;
      return rows.map((r) => ({
        id: String(r.id),
        city: String(r.city),
        appId: String(r.app_id) as CorpAppId,
        datasetKind: String(r.dataset_kind) as FlywheelExportRow["datasetKind"],
        kSize: Number(r.k_size),
        epsilonScaled: Number(r.epsilon_scaled),
        rowCount: Number(r.row_count),
        piiScrubbed: true,
        minorExcluded: true,
        objectKey: String(r.object_key),
        createdAtMs: parseEpochMs(r.created_at),
      }));
    },

    async upsertCostPerMauDaily(row) {
      assertCheck(
        isFiniteTruncAtLeast(row.activeMau, 1) &&
          isFiniteTruncAtLeast(row.totalCostMicros, 0) &&
          isFiniteTruncAtLeast(row.costPerMauMicros, 0),
        "cost_per_mau_daily invariants",
      );
      await sql`
        insert into corp.cost_per_mau_daily (
          day, app_id, city, cost_category, active_mau, total_cost_micros,
          cost_per_mau_micros, throttle_mode, updated_at
        ) values (
          ${row.day}::date, ${row.appId}, ${row.city}, ${row.costCategory},
          ${Math.trunc(row.activeMau)}, ${Math.trunc(row.totalCostMicros)},
          ${Math.trunc(row.costPerMauMicros)}, ${row.throttleMode},
          ${utcIsoString(row.updatedAtMs)}::timestamptz
        )
        on conflict (day, app_id, city, cost_category) do update set
          active_mau = excluded.active_mau,
          total_cost_micros = excluded.total_cost_micros,
          cost_per_mau_micros = excluded.cost_per_mau_micros,
          throttle_mode = excluded.throttle_mode,
          updated_at = excluded.updated_at
      `;
    },

    async listCostPerMauDaily(day) {
      const rows = day
        ? await sql<Record<string, unknown>[]>`
            select * from corp.cost_per_mau_daily where day = ${day}::date order by day desc, app_id, cost_category`
        : await sql<Record<string, unknown>[]>`
            select * from corp.cost_per_mau_daily order by day desc, app_id, cost_category`;
      return rows.map((r) => ({
        day: formatDayValue(r.day),
        appId: String(r.app_id) as CorpAppId,
        city: String(r.city),
        costCategory: String(r.cost_category) as CostCategory,
        activeMau: Number(r.active_mau),
        totalCostMicros: Number(r.total_cost_micros),
        costPerMauMicros: Number(r.cost_per_mau_micros),
        throttleMode: String(r.throttle_mode) as CostPerMauDailyRow["throttleMode"],
        updatedAtMs: parseEpochMs(r.updated_at),
      }));
    },

    async snapshot() {
      if (!inTransaction) return sql.begin(async tx => {
        await tx`set transaction isolation level repeatable read, read only`;
        return postgresRepository(tx, true).snapshot();
      });
      const receipts = await sql<DayReceipt[]>`
        select input_hash as "inputHash", report from corp.day_receipts order by revision`;
      const [
        treasuryLedger,
        ownershipUnits,
        memberAssemblyVotes,
        sponsorshipDeals,
        demandOffers,
        computeBatches,
        missions,
        videoSessions,
        evolutionProposals,
        flywheelExports,
        costPerMauDaily,
      ] = await Promise.all([
        repo.listTreasuryLedger(),
        repo.listOwnershipUnits(),
        repo.listAssemblyVotes(),
        repo.listSponsorshipDeals(),
        repo.listDemandOffers(),
        repo.listComputeBatches(),
        repo.listMissions(),
        repo.listVideoSessions(),
        repo.listEvolutionProposals(),
        repo.listFlywheelExports(),
        repo.listCostPerMauDaily(),
      ]);
      return {
        version: 1,
        dayReceipts: [...receipts],
        treasuryLedger,
        ownershipUnits,
        memberAssemblyVotes,
        sponsorshipDeals,
        demandOffers,
        computeBatches,
        missions,
        videoSessions,
        evolutionProposals,
        flywheelExports,
        costPerMauDaily,
      };
    },

    async restore(snap) {
      if (snap.version !== 1) throw new Error("Unsupported corporation snapshot");
      if (!inTransaction) return sql.begin(async tx => {
        await tx`set transaction isolation level serializable`;
        await tx`lock table corp.day_receipts in share row exclusive mode`;
        const target = postgresRepository(tx, true);
        const current = await target.snapshot();
        if (Object.values(current).some(value => Array.isArray(value) && value.length > 0)) {
          if (isDeepStrictEqual(current, snap)) return;
          throw new Error("Restore requires an empty corporation or its current snapshot");
        }
        await target.restore(snap);
      });
      for (const [index, entry] of (snap.dayReceipts ?? []).entries()) {
        await sql`insert into corp.day_receipts (day_id, revision, input_hash, report)
          values (${entry.report.dayId}, ${index + 1}, ${entry.inputHash}, ${entry.report}::jsonb)`;
      }
      for (const r of snap.treasuryLedger) await repo.insertTreasuryLedger(r);
      for (const r of snap.ownershipUnits) await repo.upsertOwnershipUnit(r);
      for (const r of snap.memberAssemblyVotes) await repo.insertAssemblyVote(r);
      for (const r of snap.sponsorshipDeals) await repo.upsertSponsorshipDeal(r);
      for (const r of snap.demandOffers) await repo.upsertDemandOffer(r);
      for (const r of snap.computeBatches) await repo.upsertComputeBatch(r);
      for (const r of snap.missions) await repo.upsertMission(r);
      for (const r of snap.videoSessions) await repo.upsertVideoSession(r);
      for (const r of snap.evolutionProposals) await repo.upsertEvolutionProposal(r);
      for (const r of snap.flywheelExports) await repo.insertFlywheelExport(r);
      for (const r of snap.costPerMauDaily) await repo.upsertCostPerMauDaily(r);
    },
  };

  return repo;
}
