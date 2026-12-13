import { DAY, RealClock, type Clock } from "../../core/src/clock.ts";
import {
  accountBalance,
  assemblyVoterEligible,
  canAccrueCommonsSurplus,
  canCastAssemblyVote,
  canCloseOffering,
  canCompleteRule152Cooldown,
  canDisbursePayout,
  canIssuePoolUnits,
  canMeterCashflow,
  canPostDoubleEntry,
  canSpendTreasury,
  canStartOffering,
  canUpdateThrottle,
  classifyCashflowThrottle,
  commonsAllocationCents,
  commonsSurplusRatePct,
  corporateTaxRatePct,
  enabled as treasuryEnabled,
  initial as initialTreasuryState,
  inv as treasuryInv,
  maxEntityVoteBps,
  maxHumanVoteBps,
  maxPoolShareBps,
  minAssemblyTenureDays,
  minorSafetyReviewJudgeAllowed,
  paidGrowthAllowed,
  payoutRailAllowed,
  pbcSpendAllowed,
  postTaxSurplusCents,
  purposeTrustClausesIntact,
  rule152ConcurrentAllowed,
  rule152CooldownDays,
  step as stepTreasury,
  surplusPerMauCents,
  taxAccrualCents,
  totalAuthorizedPoolBps,
  voteWeightAllowed,
  type Event as TreasuryEvent,
  type HolderKind,
  type LedgerAccount,
  type OfferingTrack,
  type PayoutRail,
  type PoolSide,
  type ThrottleState,
  type TreasurySpendKind,
  type TreasuryState,
} from "../../core/src/generated/corpTreasury.ts";
import { AgeAuthority, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";

export {
  accountBalance,
  assemblyVoterEligible,
  classifyCashflowThrottle,
  commonsAllocationCents,
  commonsSurplusRatePct,
  corporateTaxRatePct,
  maxEntityVoteBps,
  maxHumanVoteBps,
  maxPoolShareBps,
  minAssemblyTenureDays,
  minorSafetyReviewJudgeAllowed,
  paidGrowthAllowed,
  payoutRailAllowed,
  pbcSpendAllowed,
  postTaxSurplusCents,
  purposeTrustClausesIntact,
  rule152ConcurrentAllowed,
  rule152CooldownDays,
  surplusPerMauCents,
  taxAccrualCents,
  totalAuthorizedPoolBps,
  treasuryInv,
  voteWeightAllowed,
  type HolderKind,
  type LedgerAccount,
  type OfferingTrack,
  type PayoutRail,
  type PoolSide,
  type ThrottleState,
  type TreasuryEvent,
  type TreasurySpendKind,
  type TreasuryState,
};

export type TreasuryAccountName =
  | "cash_operating"
  | "ar_net60"
  | "stripe_reserve"
  | "tax_reserve_26pct"
  | "commons_payable_10pct"
  | "ap_payouts";

export const LEDGER_ACCOUNT_NAMES: Readonly<Record<LedgerAccount, TreasuryAccountName>> = {
  CashOperating: "cash_operating",
  ArNet60: "ar_net60",
  StripeReserve: "stripe_reserve",
  TaxReserve26Pct: "tax_reserve_26pct",
  CommonsPayable10Pct: "commons_payable_10pct",
  ApPayouts: "ap_payouts",
};

export interface TreasuryAccountBalances {
  cash_operating: number;
  ar_net60: number;
  stripe_reserve: number;
  tax_reserve_26pct: number;
  commons_payable_10pct: number;
  ap_payouts: number;
  totalDebitsCents: number;
  totalCreditsCents: number;
  balanced: boolean;
}

export interface PostDoubleEntryInput {
  fromAccount: LedgerAccount;
  toAccount: LedgerAccount;
  entryCents: number;
  memo?: string;
}

export interface AccrueCommonsSurplusInput {
  preTaxSurplusCents: number;
  purposeTrustClear?: boolean;
  purposeTrustClauses?: PurposeTrustClauses;
  memo?: string;
}

export interface AccrueCommonsSurplusReceipt {
  preTaxSurplusCents: number;
  taxReserve26PctCents: number;
  postTaxSurplusCents: number;
  commonsPayable10PctCents: number;
  atMs: number;
}

export interface UpdateThrottleInput {
  rolling30dCogsPerMauCents: number;
  runwayMonths: number;
  tsEscalationBps: number;
}

export interface PurposeTrustClauses {
  freeConsumerBelonging: boolean;
  zeroPayToRank: boolean;
  minorCommercialWallIntact: boolean;
  zeroRawPiiSale: boolean;
}

export const DEFAULT_PURPOSE_TRUST_CLAUSES: PurposeTrustClauses = {
  freeConsumerBelonging: true,
  zeroPayToRank: true,
  minorCommercialWallIntact: true,
  zeroRawPiiSale: true,
};

export interface TreasuryEngineOptions {
  clock?: Clock;
  ageAuthority?: AgeAuthority;
  initialState?: TreasuryState;
}

export interface CashflowMetrics {
  revenueCents: number;
  infraCostCents: number;
  activeMau: number;
  netDeltaCents: number;
  arpuCents: number;
  cogsPerMauCents: number;
  surplusPerMauCents: number;
  cashCents: number;
  atMs: number;
}

export interface RunwayScenarioProjection {
  label: "bear" | "base" | "bull";
  monthlyMauGrowthPct: number;
  monthlyNetCents: number;
  selfSustaining: boolean;
  runwayMonths: number | null;
  projectedCash12mCents: number;
}

export interface RunwayProjection {
  asOfMs: number;
  currentCashCents: number;
  currentMau: number;
  bear: RunwayScenarioProjection;
  base: RunwayScenarioProjection;
  bull: RunwayScenarioProjection;
}

export interface RunwayProjectionInput {
  arpuCents: number;
  cogsPerMauCents: number;
  fixedMonthlyBurnCents: number;
  bearGrowthPct?: number;
  baseGrowthPct?: number;
  bullGrowthPct?: number;
}

export interface PoolUnitGrantInput {
  holderId: string;
  poolSide: PoolSide;
  holderKind: HolderKind;
  holderAge: number;
  ageEvidence?: AgeEvidence;
  grantBps: number;
}

export interface HolderPosition {
  holderId: string;
  holderKind: HolderKind;
  patronPoolBps: number;
  capitalPoolBps: number;
  totalVoteBps: number;
}

export interface TreasurySpendOptions {
  memo?: string;
  boardApproved?: boolean;
  purposeTrustClear?: boolean;
  purposeTrustClauses?: PurposeTrustClauses;
}

export interface DisbursePayoutInput {
  payoutId?: string;
  recipientId: string;
  recipientAge: number;
  ageEvidence?: AgeEvidence;
  amountCents: number;
  rail: PayoutRail;
  isUsResident: boolean;
  isOssContractor: boolean;
  explicitOptIn: boolean;
  memo?: string;
}

export interface PayoutDisbursementRecord {
  payoutId: string;
  recipientId: string;
  amountCents: number;
  rail: PayoutRail;
  currency: "USD" | "USDC";
  isUsResident: boolean;
  isOssContractor: boolean;
  explicitOptIn: boolean;
  memo: string;
  atMs: number;
}

export interface CastAssemblyVoteInput {
  voteId?: string;
  proposalId: string;
  voterId: string;
  voterAge: number;
  ageEvidence?: AgeEvidence;
  tenureDays: number;
  hasVerifiedIrlOrWork: boolean;
  delegatedVoteBps: number;
  choice: "for" | "against" | "abstain";
}

export interface AssemblyVoteRecord {
  voteId: string;
  proposalId: string;
  voterId: string;
  choice: "for" | "against" | "abstain";
  delegatedVoteBps: number;
  tenureDays: number;
  atMs: number;
}

export interface DoubleEntryLedgerItem {
  entryId: string;
  debitAccount: string;
  creditAccount: string;
  amountCents: number;
  currency: "USD" | "USDC";
  balanceAfterCents: number;
  memo: string;
  atMs: number;
}

export interface SponsorshipSettlementBookingInput {
  dealId: string;
  sponsorName: string;
  eventName: string;
  stripeInvoiceId: string;
  settledCents: number;
  directEventCogsCents: number;
  activeMau?: number;
}

export interface SponsorshipSettlementBookingRecord {
  dealId: string;
  sponsorName: string;
  eventName: string;
  stripeInvoiceId: string;
  settledCents: number;
  directEventCogsCents: number;
  netMarginCents: number;
  revenueLedgerEntryId: string;
  cogsLedgerEntryId: string | null;
  bookedAtMs: number;
}

export interface TreasuryAuditEntry {
  atMs: number;
  action: string;
  accepted: boolean;
  code?: string;
  details: Record<string, unknown>;
}

export type TreasuryResult<T> =
  | ({ ok: true; state: TreasuryState } & T)
  | { ok: false; code: string; reason: string; state: TreasuryState };

export class TreasuryEngine {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private state: TreasuryState;
  private readonly holders = new Map<string, HolderPosition>();
  private readonly cashflowHistory: CashflowMetrics[] = [];
  private readonly payouts: PayoutDisbursementRecord[] = [];
  private readonly payoutIds = new Set<string>();
  private readonly assemblyVotes: AssemblyVoteRecord[] = [];
  private readonly assemblyVoteIndex = new Set<string>();
  private readonly assemblyVoteIds = new Set<string>();
  private readonly ledgerEntries: DoubleEntryLedgerItem[] = [];
  private readonly sponsorshipBookings: SponsorshipSettlementBookingRecord[] = [];
  private readonly bookedSponsorshipKeys = new Set<string>();
  private readonly auditLog: TreasuryAuditEntry[] = [];
  private offeringClosedAtMs: number | null = null;
  private seq = 0;

  constructor(opts: TreasuryEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.state = opts.initialState ? { ...opts.initialState } : { ...initialTreasuryState };
    if (!treasuryInv(this.state)) {
      throw new Error("TreasuryEngine initialState violates corpTreasury invariants");
    }
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  /**
   * Generated ids share a namespace with caller-supplied ids, so a generated candidate can land on
   * a key a caller already took (for example an explicit `PREFIX_1`). Advance until the key is free
   * so a generated id never replaces a stored record.
   */
  private nextFreeId(prefix: string, isOccupied: (id: string) => boolean): string {
    let id = this.nextId(prefix);
    while (isOccupied(id)) id = this.nextId(prefix);
    return id;
  }

  private nextUniqueId(prefix: string, used: ReadonlySet<string>): string {
    return this.nextFreeId(prefix, (id) => used.has(id));
  }

  getState(): TreasuryState {
    return { ...this.state };
  }

  resumeDay(
    cashCents: number,
    ledger: readonly { id: string }[],
    votes: readonly { id: string; proposalId: string; voterId: string }[],
  ): void {
    const restored = { ...this.state, cashCents };
    if (!Number.isSafeInteger(cashCents) || !treasuryInv(restored)) throw new Error("Invalid treasury receipt balance");
    this.state = restored;
    for (const row of ledger) this.payoutIds.add(row.id);
    for (const vote of votes) {
      this.assemblyVoteIds.add(vote.id);
      this.assemblyVoteIndex.add(JSON.stringify([vote.proposalId, vote.voterId]));
    }
  }

  verifyInvariants(): boolean {
    return treasuryInv(this.state);
  }

  getHolder(holderId: string): HolderPosition | undefined {
    const pos = this.holders.get(holderId.trim());
    return pos ? { ...pos } : undefined;
  }

  listHolders(): HolderPosition[] {
    return [...this.holders.values()].map((h) => ({ ...h }));
  }

  // These getters returned the live arrays: a caller could push a fabricated payout,
  // vote, ledger entry or booking, or rewrite a stored row in place.
  getCashflowHistory(): readonly CashflowMetrics[] {
    return this.cashflowHistory.map((r) => ({ ...r }));
  }

  getPayouts(): readonly PayoutDisbursementRecord[] {
    return Array.from(this.payouts.values(), payout => ({ ...payout }));
  }

  getAssemblyVotes(proposalId?: string): readonly AssemblyVoteRecord[] {
    const votes = Array.from(this.assemblyVotes.values(), vote => ({ ...vote }));
    return proposalId === undefined ? votes : votes.filter(v => v.proposalId === proposalId);
  }

  getLedgerEntries(): readonly DoubleEntryLedgerItem[] {
    return this.ledgerEntries.map((r) => ({ ...r }));
  }

  getSponsorshipBookings(): readonly SponsorshipSettlementBookingRecord[] {
    return this.sponsorshipBookings.map((r) => ({ ...r }));
  }

  getAccountBalances(): TreasuryAccountBalances {
    return {
      cash_operating: this.state.cashCents,
      ar_net60: this.state.arNet60Cents,
      stripe_reserve: this.state.stripeReserveCents,
      tax_reserve_26pct: this.state.taxReserve26PctCents,
      commons_payable_10pct: this.state.commonsPayable10PctCents,
      ap_payouts: this.state.apPayoutsCents,
      totalDebitsCents: this.state.totalDebitsCents,
      totalCreditsCents: this.state.totalCreditsCents,
      balanced: this.state.totalDebitsCents === this.state.totalCreditsCents,
    };
  }

  /**
   * Post a balanced double-entry transfer between two of the six named treasury accounts
   * (`cash_operating`, `ar_net60`, `stripe_reserve`, `tax_reserve_26pct`, `commons_payable_10pct`, `ap_payouts`).
   */
  postDoubleEntry(input: PostDoubleEntryInput): TreasuryResult<{ accounts: TreasuryAccountBalances }> {
    const entryCents = Math.trunc(input.entryCents);
    if (!Number.isSafeInteger(entryCents) || entryCents <= 0 || input.fromAccount === input.toAccount) {
      const code = input.fromAccount === input.toAccount ? "SAME_ACCOUNT_TRANSFER" : "INVALID_ENTRY_AMOUNT";
      const reason =
        code === "SAME_ACCOUNT_TRANSFER"
          ? "Double-entry transfer requires distinct source and destination accounts."
          : "Double-entry transfer amount must be a positive safe integer.";
      this.recordAudit("postDoubleEntry", false, { ...input, entryCents }, code);
      return { ok: false, code, reason, state: this.getState() };
    }
    const ev: TreasuryEvent = {
      type: "postDoubleEntry",
      fromAccount: input.fromAccount,
      toAccount: input.toAccount,
      entryCents,
    };
    if (
      !canPostDoubleEntry(this.state, input.fromAccount, input.toAccount, entryCents) ||
      !treasuryEnabled(this.state, ev)
    ) {
      const available = accountBalance(this.state, input.fromAccount);
      const reason = `Account ${LEDGER_ACCOUNT_NAMES[input.fromAccount]} balance (${available}c) is below transfer (${entryCents}c).`;
      this.recordAudit("postDoubleEntry", false, { ...input, entryCents, available }, "INSUFFICIENT_ACCOUNT_BALANCE");
      return { ok: false, code: "INSUFFICIENT_ACCOUNT_BALANCE", reason, state: this.getState() };
    }
    this.state = stepTreasury(this.state, ev);
    this.recordLedger(
      LEDGER_ACCOUNT_NAMES[input.toAccount],
      LEDGER_ACCOUNT_NAMES[input.fromAccount],
      entryCents,
      "USD",
      input.memo ?? `Transfer ${LEDGER_ACCOUNT_NAMES[input.fromAccount]} -> ${LEDGER_ACCOUNT_NAMES[input.toAccount]}`,
    );
    const accounts = this.getAccountBalances();
    this.recordAudit("postDoubleEntry", true, {
      fromAccount: LEDGER_ACCOUNT_NAMES[input.fromAccount],
      toAccount: LEDGER_ACCOUNT_NAMES[input.toAccount],
      entryCents,
      accounts,
    });
    return { ok: true, state: this.getState(), accounts };
  }

  /**
   * Accrue the 26% corporate tax reserve and 10% positive post-tax operating surplus Commons allocation
   * (`tax_reserve_26pct` and `commons_payable_10pct`) subject to all 4 Purpose Trust Golden Share clauses.
   */
  accrueCommonsSurplus(
    input: AccrueCommonsSurplusInput,
  ): TreasuryResult<{ accrual: AccrueCommonsSurplusReceipt; accounts: TreasuryAccountBalances }> {
    const preTax = Math.trunc(input.preTaxSurplusCents);
    const clauses = input.purposeTrustClauses ?? DEFAULT_PURPOSE_TRUST_CLAUSES;
    const clausesOk = purposeTrustClausesIntact(
      clauses.freeConsumerBelonging,
      clauses.zeroPayToRank,
      clauses.minorCommercialWallIntact,
      clauses.zeroRawPiiSale,
    );
    const purposeTrustClear = (input.purposeTrustClear ?? true) && clausesOk;

    if (!purposeTrustClear) {
      const reason = "Perpetual Purpose Trust 4-clause Golden Share veto blocked Commons surplus accrual.";
      this.recordAudit("accrueCommonsSurplus", false, { preTaxSurplusCents: preTax }, "PURPOSE_TRUST_VETO");
      return { ok: false, code: "PURPOSE_TRUST_VETO", reason, state: this.getState() };
    }

    if (!Number.isSafeInteger(preTax) || preTax <= 0) {
      const reason = "Commons surplus accrual applies strictly to positive post-tax operating surplus (never negative EBIT or zero).";
      this.recordAudit("accrueCommonsSurplus", false, { preTaxSurplusCents: preTax }, "NON_POSITIVE_OPERATING_SURPLUS");
      return { ok: false, code: "NON_POSITIVE_OPERATING_SURPLUS", reason, state: this.getState() };
    }

    const ev: TreasuryEvent = {
      type: "accrueCommonsSurplus",
      preTaxSurplusCents: preTax,
      purposeTrustClear,
    };
    if (
      !canAccrueCommonsSurplus(this.state, preTax, purposeTrustClear) ||
      !treasuryEnabled(this.state, ev)
    ) {
      const taxCents = taxAccrualCents(preTax);
      const commonsCents = commonsAllocationCents(preTax);
      const code = taxCents + commonsCents <= 0 ? "NON_POSITIVE_OPERATING_SURPLUS" : "INSUFFICIENT_TREASURY_CASH";
      const reason =
        code === "NON_POSITIVE_OPERATING_SURPLUS"
          ? "Pre-tax surplus is too small to accrue non-zero tax or Commons reserves."
          : `Required tax + Commons reserve (${taxCents + commonsCents}c) exceeds cash_operating (${this.state.cashCents}c).`;
      this.recordAudit("accrueCommonsSurplus", false, { preTaxSurplusCents: preTax, taxCents, commonsCents }, code);
      return { ok: false, code, reason, state: this.getState() };
    }

    const taxCents = taxAccrualCents(preTax);
    const postTax = postTaxSurplusCents(preTax);
    const commonsCents = commonsAllocationCents(preTax);
    this.state = stepTreasury(this.state, ev);
    if (taxCents > 0) {
      this.recordLedger("tax_reserve_26pct", "cash_operating", taxCents, "USD", input.memo || "26% corporate tax reserve accrual");
    }
    if (commonsCents > 0) {
      this.recordLedger("commons_payable_10pct", "cash_operating", commonsCents, "USD", input.memo || "10% post-tax operating surplus Commons allocation");
    }
    const accrual: AccrueCommonsSurplusReceipt = {
      preTaxSurplusCents: preTax,
      taxReserve26PctCents: taxCents,
      postTaxSurplusCents: postTax,
      commonsPayable10PctCents: commonsCents,
      atMs: this.clock.now(),
    };
    const accounts = this.getAccountBalances();
    this.recordAudit("accrueCommonsSurplus", true, { accrual, accounts });
    return { ok: true, state: this.getState(), accrual, accounts };
  }

  /**
   * Update the formal 4-state cashflow & margin throttle (`ThrottleNormal -> ThrottleCautious ->
   * ThrottleConserve -> ThrottleFreezePaidGrowth`) using `corpTreasury` pure rules.
   */
  updateThrottle(input: UpdateThrottleInput): TreasuryResult<{
    throttle: ThrottleState;
    paidGrowthAllowed: boolean;
    minorSafetyReviewJudgeAllowed: boolean;
  }> {
    const cogs = Math.trunc(input.rolling30dCogsPerMauCents);
    const runway = Math.trunc(input.runwayMonths);
    const tsBps = Math.trunc(input.tsEscalationBps);
    if (!Number.isSafeInteger(cogs) || !Number.isSafeInteger(runway) || !Number.isSafeInteger(tsBps)) {
      const reason = "Throttle metrics must be finite integers.";
      this.recordAudit("updateThrottle", false, { ...input }, "INVALID_THROTTLE_INPUT");
      return { ok: false, code: "INVALID_THROTTLE_INPUT", reason, state: this.getState() };
    }
    const ev: TreasuryEvent = {
      type: "updateThrottle",
      rolling30dCogsPerMauCents: cogs,
      runwayMonths: runway,
      tsEscalationBps: tsBps,
    };
    if (!canUpdateThrottle(this.state, cogs, runway, tsBps) || !treasuryEnabled(this.state, ev)) {
      const reason = "Throttle inputs out of bounds (cogs >= 0, runwayMonths >= -1, tsEscalationBps in [0, 10000]).";
      this.recordAudit("updateThrottle", false, { cogs, runway, tsBps }, "INVALID_THROTTLE_INPUT");
      return { ok: false, code: "INVALID_THROTTLE_INPUT", reason, state: this.getState() };
    }
    this.state = stepTreasury(this.state, ev);
    const throttle = this.state.throttle;
    const result = {
      throttle,
      paidGrowthAllowed: paidGrowthAllowed(throttle),
      minorSafetyReviewJudgeAllowed: minorSafetyReviewJudgeAllowed(throttle),
    };
    this.recordAudit("updateThrottle", true, { cogs, runway, tsBps, ...result });
    return { ok: true, state: this.getState(), ...result };
  }

  getAuditLog(): readonly TreasuryAuditEntry[] {
    return this.auditLog.map((r) => ({ ...r, details: { ...r.details } }));
  }

  private recordAudit(action: string, accepted: boolean, details: Record<string, unknown>, code?: string): void {
    this.auditLog.push({
      atMs: this.clock.now(),
      action,
      accepted,
      ...(code ? { code } : {}),
      details,
    });
  }

  private recordLedger(
    debitAccount: string,
    creditAccount: string,
    amountCents: number,
    currency: "USD" | "USDC",
    memo: string,
    balanceAfterCents: number = this.state.cashCents,
  ): string | null {
    if (amountCents <= 0) return null;
    const entryId = this.nextId("tr_led");
    this.ledgerEntries.push({
      entryId,
      debitAccount,
      creditAccount,
      amountCents,
      currency,
      balanceAfterCents,
      memo,
      atMs: this.clock.now(),
    });
    return entryId;
  }

  /**
   * Book a settled Stripe sponsorship invoice and its 42% direct event F&B/venue/COI COGS
   * into the formal double-entry treasury ledger.
   */
  bookSponsorshipSettlement(
    input: SponsorshipSettlementBookingInput,
  ): TreasuryResult<{ booking: SponsorshipSettlementBookingRecord }> {
    const dealId = input.dealId.trim();
    const invoiceId = input.stripeInvoiceId.trim();
    const settledCents = Math.trunc(input.settledCents);
    const directEventCogsCents = Math.trunc(input.directEventCogsCents);
    const activeMau = Math.trunc(input.activeMau ?? this.state.mauCount);

    if (!dealId || !invoiceId) {
      const reason = "Sponsorship settlement booking requires non-empty dealId and stripeInvoiceId.";
      this.recordAudit("bookSponsorshipSettlement", false, { dealId, stripeInvoiceId: invoiceId }, "INVALID_SPONSORSHIP_BOOKING");
      return { ok: false, code: "INVALID_SPONSORSHIP_BOOKING", reason, state: this.getState() };
    }

    const dealKey = `deal:${dealId}`;
    const invKey = `inv:${invoiceId}`;
    if (this.bookedSponsorshipKeys.has(dealKey) || this.bookedSponsorshipKeys.has(invKey)) {
      const reason = `Sponsorship settlement '${dealId}' / invoice '${invoiceId}' is already booked in treasury.`;
      this.recordAudit("bookSponsorshipSettlement", false, { dealId, stripeInvoiceId: invoiceId }, "DUPLICATE_SPONSORSHIP_INVOICE");
      return { ok: false, code: "DUPLICATE_SPONSORSHIP_INVOICE", reason, state: this.getState() };
    }

    if (
      !Number.isSafeInteger(settledCents) ||
      !Number.isSafeInteger(directEventCogsCents) ||
      !Number.isSafeInteger(activeMau) ||
      settledCents <= 0 ||
      directEventCogsCents < 0 ||
      directEventCogsCents > settledCents ||
      activeMau < 0 ||
      !Number.isSafeInteger(this.state.cashCents + settledCents)
    ) {
      const reason = "Sponsorship settlement revenue and 42% event COGS must be valid non-negative integers with COGS <= revenue.";
      this.recordAudit(
        "bookSponsorshipSettlement",
        false,
        { dealId, stripeInvoiceId: invoiceId, settledCents, directEventCogsCents },
        "INVALID_SPONSORSHIP_BOOKING",
      );
      return { ok: false, code: "INVALID_SPONSORSHIP_BOOKING", reason, state: this.getState() };
    }

    const ev: TreasuryEvent = {
      type: "meterCashflow",
      revenueCents: settledCents,
      infraCostCents: directEventCogsCents,
      activeMau,
    };
    if (!canMeterCashflow(this.state, settledCents, directEventCogsCents, activeMau) || !treasuryEnabled(this.state, ev)) {
      const reason = "Formal corpTreasury meterCashflow guard rejected sponsorship settlement booking.";
      this.recordAudit("bookSponsorshipSettlement", false, { dealId, stripeInvoiceId: invoiceId, settledCents, directEventCogsCents }, "INSOLVENCY_BLOCKED");
      return { ok: false, code: "INSOLVENCY_BLOCKED", reason, state: this.getState() };
    }

    const cashBeforeCents = this.state.cashCents;
    this.state = stepTreasury(this.state, ev);
    const revenueLedgerEntryId = this.recordLedger(
      "pbc_operating_cash",
      "sponsorship_stripe_invoice_revenue",
      settledCents,
      "USD",
      `Stripe invoice ${invoiceId} settlement (${dealId}: ${input.sponsorName} — ${input.eventName})`,
      cashBeforeCents + settledCents,
    )!;
    const cogsLedgerEntryId = this.recordLedger(
      "sponsorship_event_cogs_42pct",
      "pbc_operating_cash",
      directEventCogsCents,
      "USD",
      `42% direct event F&B/venue/COI COGS (${dealId}: ${invoiceId})`,
      this.state.cashCents,
    );

    const booking: SponsorshipSettlementBookingRecord = {
      dealId,
      sponsorName: input.sponsorName,
      eventName: input.eventName,
      stripeInvoiceId: invoiceId,
      settledCents,
      directEventCogsCents,
      netMarginCents: settledCents - directEventCogsCents,
      revenueLedgerEntryId,
      cogsLedgerEntryId,
      bookedAtMs: this.clock.now(),
    };
    this.bookedSponsorshipKeys.add(dealKey);
    this.bookedSponsorshipKeys.add(invKey);
    this.sponsorshipBookings.push(booking);
    this.recordAudit("bookSponsorshipSettlement", true, { ...booking });
    return { ok: true, state: this.getState(), booking: { ...booking } };
  }

  meterCashflow(
    revenueCents: number,
    infraCostCents: number,
    activeMau: number,
  ): TreasuryResult<{ metrics: CashflowMetrics }> {
    const rev = revenueCents;
    const cost = infraCostCents;
    const mau = activeMau;
    // The generated spec arithmetic throws RangeError past 2^53. Reject non-finite or overflowing
    // inputs here so this result-returning API never throws into its caller.
    if (
      !Number.isSafeInteger(rev) ||
      !Number.isSafeInteger(cost) ||
      !Number.isSafeInteger(mau) ||
      !Number.isSafeInteger(this.state.cashCents + rev)
    ) {
      const reason = "Revenue, infra cost, and active MAU must be finite whole numbers within exact integer range.";
      this.recordAudit("meterCashflow", false, { revenueCents: String(revenueCents), infraCostCents: String(infraCostCents), activeMau: String(activeMau) }, "INVALID_CASHFLOW_INPUT");
      return { ok: false, code: "INVALID_CASHFLOW_INPUT", reason, state: this.getState() };
    }
    const ev: TreasuryEvent = {
      type: "meterCashflow",
      revenueCents: rev,
      infraCostCents: cost,
      activeMau: mau,
    };

    if (!canMeterCashflow(this.state, rev, cost, mau) || !treasuryEnabled(this.state, ev)) {
      const code = rev < 0 || cost < 0 || mau < 0 ? "INVALID_CASHFLOW_INPUT" : "INSOLVENCY_BLOCKED";
      const reason =
        code === "INVALID_CASHFLOW_INPUT"
          ? "Revenue, infra cost, and active MAU must be non-negative."
          : `Infra cost (${cost}c) exceeds available cash + revenue (${this.state.cashCents + rev}c).`;
      this.recordAudit("meterCashflow", false, { revenueCents: rev, infraCostCents: cost, activeMau: mau }, code);
      return { ok: false, code, reason, state: this.getState() };
    }

    const cashBeforeCents = this.state.cashCents;
    this.state = stepTreasury(this.state, ev);
    // One step books both legs; the revenue row shows the cash before the cost leg is paid.
    if (rev > 0) {
      this.recordLedger("pbc_operating_cash", "operating_revenue", rev, "USD", "Metered operating revenue", cashBeforeCents + rev);
    }
    if (cost > 0) this.recordLedger("infra_cogs_expense", "pbc_operating_cash", cost, "USD", "Metered infra COGS");

    const metrics: CashflowMetrics = {
      revenueCents: rev,
      infraCostCents: cost,
      activeMau: mau,
      netDeltaCents: rev - cost,
      arpuCents: mau > 0 ? Math.trunc(rev / mau) : 0,
      cogsPerMauCents: mau > 0 ? Math.trunc(cost / mau) : 0,
      surplusPerMauCents: surplusPerMauCents(rev, cost, mau),
      cashCents: this.state.cashCents,
      atMs: this.clock.now(),
    };
    this.cashflowHistory.push(metrics);
    this.recordAudit("meterCashflow", true, { ...metrics });
    return { ok: true, state: this.getState(), metrics };
  }

  /**
   * Spend from the DE PBC operating treasury subject to the 4-clause Perpetual Purpose Trust
   * Golden Share veto (`purposeTrustClausesIntact`) and Board approval for `PbcCashDividend`.
   */
  spend(
    amountCents: number,
    spendKind: TreasurySpendKind,
    optsOrMemo: string | TreasurySpendOptions = {},
  ): TreasuryResult<{ spentCents: number }> {
    const opts: TreasurySpendOptions = typeof optsOrMemo === "string" ? { memo: optsOrMemo } : optsOrMemo;
    const memo = opts.memo ?? "";
    const amount = amountCents;
    if (!Number.isSafeInteger(amount) || (spendKind === "PbcCashDividend" && !Number.isSafeInteger(this.state.dividendsPaidCents + amount))) {
      return { ok: false, code: "INVALID_SPEND_AMOUNT", reason: "Use whole cents within range.", state: this.getState() };
    }
    const clauses = opts.purposeTrustClauses ?? DEFAULT_PURPOSE_TRUST_CLAUSES;
    const clausesOk = purposeTrustClausesIntact(
      clauses.freeConsumerBelonging,
      clauses.zeroPayToRank,
      clauses.minorCommercialWallIntact,
      clauses.zeroRawPiiSale,
    );
    const purposeTrustClear = (opts.purposeTrustClear ?? true) && clausesOk;
    const boardApproved = opts.boardApproved ?? (spendKind !== "PbcCashDividend");

    if (!purposeTrustClear) {
      const reason =
        "Perpetual Purpose Trust 4-clause Golden Share veto blocked treasury spend (belonging, zero pay-to-rank, minor commercial wall, or zero PII sale breached).";
      this.recordAudit("spendTreasury", false, { amountCents: amount, spendKind, memo, clauses }, "PURPOSE_TRUST_VETO");
      return { ok: false, code: "PURPOSE_TRUST_VETO", reason, state: this.getState() };
    }

    if (!pbcSpendAllowed(spendKind, boardApproved, purposeTrustClear)) {
      const reason = "DE PBC cash dividend requires explicit PBC Board approval and clear Purpose Trust Golden Share.";
      this.recordAudit(
        "spendTreasury",
        false,
        { amountCents: amount, spendKind, boardApproved, purposeTrustClear, memo },
        "PBC_BOARD_APPROVAL_REQUIRED",
      );
      return { ok: false, code: "PBC_BOARD_APPROVAL_REQUIRED", reason, state: this.getState() };
    }

    const ev: TreasuryEvent = {
      type: "spendTreasury",
      amountCents: amount,
      spendKind,
      boardApproved,
      purposeTrustClear,
    };
    if (!canSpendTreasury(this.state, amount, spendKind, boardApproved, purposeTrustClear) || !treasuryEnabled(this.state, ev)) {
      const code = amount <= 0 ? "INVALID_SPEND_AMOUNT" : "INSUFFICIENT_TREASURY_CASH";
      const reason =
        code === "INVALID_SPEND_AMOUNT"
          ? "Spend amount must be positive."
          : `Requested spend (${amount}c) exceeds treasury cash (${this.state.cashCents}c).`;
      this.recordAudit("spendTreasury", false, { amountCents: amount, spendKind, memo }, code);
      return { ok: false, code, reason, state: this.getState() };
    }

    this.state = stepTreasury(this.state, ev);
    this.recordLedger(`spend_${spendKind.toLowerCase()}`, "pbc_operating_cash", amount, "USD", memo || spendKind);
    this.recordAudit("spendTreasury", true, {
      amountCents: amount,
      spendKind,
      boardApproved,
      purposeTrustClear,
      memo,
      remainingCashCents: this.state.cashCents,
    });
    return { ok: true, state: this.getState(), spentCents: amount };
  }

  /**
   * Minimal-Crypto Fiat-First disbursement rail (`StripeConnect | ACH | Tremendous`), with
   * `IntlOssStablecoinOptIn` strictly gated to non-US open-source contractors with explicit opt-in.
   */
  disbursePayout(input: DisbursePayoutInput): TreasuryResult<{ payout: PayoutDisbursementRecord }> {
    const recipientId = input.recipientId.trim();
    if (!recipientId) {
      const reason = "Payout recipient id must be a non-empty string.";
      this.recordAudit("disbursePayout", false, { recipientId: input.recipientId, rail: input.rail }, "INVALID_RECIPIENT_ID");
      return { ok: false, code: "INVALID_RECIPIENT_ID", reason, state: this.getState() };
    }
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: recipientId, statedAge: input.recipientAge },
      input.ageEvidence,
      "Treasury payout",
    );
    if (!ageCheck.ok) {
      this.recordAudit("disbursePayout", false, { recipientId: input.recipientId, rail: input.rail }, ageCheck.code);
      return { ok: false, code: ageCheck.code, reason: ageCheck.reason, state: this.getState() };
    }

    const explicitPayoutId = input.payoutId !== undefined ? input.payoutId.trim() : undefined;
    if (explicitPayoutId !== undefined && explicitPayoutId.length === 0) {
      const reason = "Payout id must be a non-empty string when provided.";
      this.recordAudit(
        "disbursePayout",
        false,
        { recipientId: input.recipientId, payoutId: input.payoutId, rail: input.rail },
        "INVALID_PAYOUT_ID",
      );
      return { ok: false, code: "INVALID_PAYOUT_ID", reason, state: this.getState() };
    }
    if (explicitPayoutId !== undefined && this.payoutIds.has(explicitPayoutId)) {
      const reason = `Payout '${explicitPayoutId}' has already been disbursed.`;
      this.recordAudit(
        "disbursePayout",
        false,
        { recipientId: input.recipientId, payoutId: explicitPayoutId, rail: input.rail },
        "DUPLICATE_PAYOUT_ID",
      );
      return { ok: false, code: "DUPLICATE_PAYOUT_ID", reason, state: this.getState() };
    }

    const amount = input.amountCents;
    if (!Number.isSafeInteger(amount)) {
      return { ok: false, code: "INVALID_PAYOUT_AMOUNT", reason: "Use whole cents within range.", state: this.getState() };
    }
    if (!payoutRailAllowed(input.isUsResident, input.isOssContractor, input.explicitOptIn, input.rail)) {
      const reason =
        "Minimal-Crypto rail policy: US residents and normal members always settle via fiat (StripeConnect, ACH, Tremendous); IntlOssStablecoinOptIn is strictly restricted to non-US OSS contractors with explicit opt-in.";
      this.recordAudit(
        "disbursePayout",
        false,
        {
          recipientId: input.recipientId,
          rail: input.rail,
          isUsResident: input.isUsResident,
          isOssContractor: input.isOssContractor,
          explicitOptIn: input.explicitOptIn,
        },
        "CRYPTO_RAIL_PROHIBITED",
      );
      return { ok: false, code: "CRYPTO_RAIL_PROHIBITED", reason, state: this.getState() };
    }

    const ev: TreasuryEvent = {
      type: "disbursePayout",
      amountCents: amount,
      rail: input.rail,
      isUsResident: input.isUsResident,
      isOssContractor: input.isOssContractor,
      explicitOptIn: input.explicitOptIn,
    };
    if (
      !canDisbursePayout(this.state, amount, input.rail, input.isUsResident, input.isOssContractor, input.explicitOptIn) ||
      !treasuryEnabled(this.state, ev)
    ) {
      const code = amount <= 0 ? "INVALID_PAYOUT_AMOUNT" : "INSUFFICIENT_TREASURY_CASH";
      const reason =
        code === "INVALID_PAYOUT_AMOUNT"
          ? "Payout amount must be positive."
          : `Payout (${amount}c) exceeds available treasury cash (${this.state.cashCents}c).`;
      this.recordAudit("disbursePayout", false, { recipientId: input.recipientId, amountCents: amount, rail: input.rail }, code);
      return { ok: false, code, reason, state: this.getState() };
    }

    // The payout id is final before the treasury is debited.
    const payoutId = explicitPayoutId ?? this.nextUniqueId("tr_pay", this.payoutIds);
    this.state = stepTreasury(this.state, ev);
    const currency: "USD" | "USDC" = input.rail === "IntlOssStablecoinOptIn" ? "USDC" : "USD";
    const payout: PayoutDisbursementRecord = {
      payoutId,
      recipientId,
      amountCents: amount,
      rail: input.rail,
      currency,
      isUsResident: input.isUsResident,
      isOssContractor: input.isOssContractor,
      explicitOptIn: input.explicitOptIn,
      memo: input.memo ?? "",
      atMs: this.clock.now(),
    };
    this.payoutIds.add(payoutId);
    this.payouts.push(payout);
    this.recordLedger(
      `payout_${input.rail.toLowerCase()}`,
      "pbc_operating_cash",
      amount,
      currency,
      input.memo || `Payout to ${recipientId}`,
    );
    this.recordAudit("disbursePayout", true, { payout });
    return { ok: true, state: this.getState(), payout: { ...payout } };
  }

  /**
   * Digital Member Assembly governance vote: 1-adult-1-vote, >= 60d tenure, verified IRL/work
   * Sybil anchor, and hard 50 bps (0.5%) delegated vote weight cap.
   */
  castAssemblyVote(input: CastAssemblyVoteInput): TreasuryResult<{ vote: AssemblyVoteRecord }> {
    const proposalId = input.proposalId.trim();
    const voterId = input.voterId.trim();
    if (!proposalId || !voterId) {
      const reason = "Assembly vote proposal and voter ids must be non-empty strings.";
      this.recordAudit("castAssemblyVote", false, { proposalId: input.proposalId, voterId: input.voterId }, "INVALID_VOTE_ID");
      return { ok: false, code: "INVALID_VOTE_ID", reason, state: this.getState() };
    }
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: voterId, statedAge: input.voterAge },
      input.ageEvidence,
      "Digital Member Assembly vote",
    );
    if (!ageCheck.ok) {
      this.recordAudit("castAssemblyVote", false, { proposalId: input.proposalId, voterId: input.voterId }, ageCheck.code);
      return { ok: false, code: ageCheck.code, reason: ageCheck.reason, state: this.getState() };
    }

    const dedupKey = JSON.stringify([proposalId, voterId]);
    if (this.assemblyVoteIndex.has(dedupKey)) {
      const reason = `Voter '${input.voterId}' has already voted on proposal '${input.proposalId}'.`;
      this.recordAudit("castAssemblyVote", false, { proposalId: input.proposalId, voterId: input.voterId }, "ALREADY_VOTED");
      return { ok: false, code: "ALREADY_VOTED", reason, state: this.getState() };
    }

    const explicitVoteId = input.voteId !== undefined ? input.voteId.trim() : undefined;
    if (explicitVoteId !== undefined && explicitVoteId.length === 0) {
      const reason = "Assembly vote id must be a non-empty string when provided.";
      this.recordAudit(
        "castAssemblyVote",
        false,
        { proposalId: input.proposalId, voterId: input.voterId, voteId: input.voteId },
        "INVALID_VOTE_ID",
      );
      return { ok: false, code: "INVALID_VOTE_ID", reason, state: this.getState() };
    }
    if (explicitVoteId !== undefined && this.assemblyVoteIds.has(explicitVoteId)) {
      const reason = `Assembly vote '${explicitVoteId}' has already been recorded.`;
      this.recordAudit(
        "castAssemblyVote",
        false,
        { proposalId: input.proposalId, voterId: input.voterId, voteId: explicitVoteId },
        "DUPLICATE_VOTE_ID",
      );
      return { ok: false, code: "DUPLICATE_VOTE_ID", reason, state: this.getState() };
    }

    const { tenureDays, delegatedVoteBps } = input;
    if (!Number.isSafeInteger(tenureDays) || !Number.isSafeInteger(delegatedVoteBps)) {
      return { ok: false, code: "INVALID_VOTE", reason: "Use a proposal ID and whole days and basis points.", state: this.getState() };
    }

    if (!assemblyVoterEligible(ageCheck.age, tenureDays, input.hasVerifiedIrlOrWork)) {
      const code = tenureDays < minAssemblyTenureDays ? "TENURE_NOT_MET" : "SYBIL_ANCHOR_REQUIRED";
      const reason =
        code === "TENURE_NOT_MET"
          ? `Assembly voting requires >= ${minAssemblyTenureDays} days tenure (got ${tenureDays}).`
          : "Assembly voting requires a verified IRL check-in or contributor work record.";
      this.recordAudit("castAssemblyVote", false, { proposalId: input.proposalId, voterId: input.voterId, tenureDays }, code);
      return { ok: false, code, reason, state: this.getState() };
    }

    const ev: TreasuryEvent = {
      type: "castAssemblyVote",
      voterAge: ageCheck.age,
      tenureDays,
      hasVerifiedIrlOrWork: input.hasVerifiedIrlOrWork,
      delegatedVoteBps,
    };
    if (
      !canCastAssemblyVote(this.state, ageCheck.age, tenureDays, input.hasVerifiedIrlOrWork, delegatedVoteBps) ||
      !treasuryEnabled(this.state, ev)
    ) {
      const reason = `Delegated vote weight (${delegatedVoteBps} bps) must be in [1, ${maxHumanVoteBps}] bps.`;
      this.recordAudit(
        "castAssemblyVote",
        false,
        { proposalId: input.proposalId, voterId: input.voterId, delegatedVoteBps },
        "VOTE_CAP_EXCEEDED",
      );
      return { ok: false, code: "VOTE_CAP_EXCEEDED", reason, state: this.getState() };
    }

    this.state = stepTreasury(this.state, ev);
    const voteId = explicitVoteId ?? this.nextUniqueId("asm_vote", this.assemblyVoteIds);
    const vote: AssemblyVoteRecord = {
      voteId,
      proposalId,
      voterId,
      choice: input.choice,
      delegatedVoteBps,
      tenureDays,
      atMs: this.clock.now(),
    };
    this.assemblyVoteIds.add(voteId);
    this.assemblyVoteIndex.add(dedupKey);
    this.assemblyVotes.push(vote);
    this.recordAudit("castAssemblyVote", true, { vote });
    return { ok: true, state: this.getState(), vote: { ...vote } };
  }

  issueUnits(input: PoolUnitGrantInput): TreasuryResult<{ holder: HolderPosition }> {
    const grantBps = input.grantBps;
    if (!Number.isSafeInteger(grantBps)) {
      return { ok: false, code: "INVALID_GRANT", reason: "Use whole basis points.", state: this.getState() };
    }
    const holderId = input.holderId.trim();
    if (!holderId) {
      const reason = "Pool unit holder id must be a non-empty string.";
      this.recordAudit("issuePoolUnits", false, { holderId: input.holderId, poolSide: input.poolSide }, "INVALID_HOLDER_ID");
      return { ok: false, code: "INVALID_HOLDER_ID", reason, state: this.getState() };
    }
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: holderId, statedAge: input.holderAge },
      input.ageEvidence,
      "Treasury ownership unit grant",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_OWNERSHIP_PROHIBITED" : ageCheck.code;
      this.recordAudit("issuePoolUnits", false, { holderId: input.holderId, poolSide: input.poolSide }, code);
      return { ok: false, code, reason: ageCheck.reason, state: this.getState() };
    }

    const existing = this.holders.get(holderId);
    if (existing && existing.holderKind !== input.holderKind) {
      const reason = `Holder '${input.holderId}' is registered as ${existing.holderKind}, not ${input.holderKind}.`;
      this.recordAudit("issuePoolUnits", false, { holderId: input.holderId }, "HOLDER_KIND_MISMATCH");
      return { ok: false, code: "HOLDER_KIND_MISMATCH", reason, state: this.getState() };
    }

    const resultingVoteBps = (existing?.totalVoteBps ?? 0) + grantBps;
    if (!voteWeightAllowed(input.holderKind, resultingVoteBps)) {
      const cap = input.holderKind === "HumanHolder" ? maxHumanVoteBps : maxEntityVoteBps;
      const reason = `${input.holderKind} resulting vote weight (${resultingVoteBps} bps) exceeds cap (${cap} bps).`;
      this.recordAudit("issuePoolUnits", false, { holderId: input.holderId, resultingVoteBps }, "VOTE_CAP_EXCEEDED");
      return { ok: false, code: "VOTE_CAP_EXCEEDED", reason, state: this.getState() };
    }

    const ev: TreasuryEvent = {
      type: "issuePoolUnits",
      poolSide: input.poolSide,
      holderKind: input.holderKind,
      holderAge: ageCheck.age,
      grantBps,
      resultingVoteBps,
    };
    if (!canIssuePoolUnits(this.state, input.poolSide, input.holderKind, ageCheck.age, grantBps, resultingVoteBps)) {
      const reason = `Pool issuance of ${grantBps} bps on ${input.poolSide} would exceed 50/50 cap (${maxPoolShareBps} bps).`;
      this.recordAudit("issuePoolUnits", false, { holderId: input.holderId, resultingVoteBps }, "POOL_CAP_EXCEEDED");
      return { ok: false, code: "POOL_CAP_EXCEEDED", reason, state: this.getState() };
    }

    this.state = stepTreasury(this.state, ev);
    const updated: HolderPosition = {
      holderId,
      holderKind: input.holderKind,
      patronPoolBps: (existing?.patronPoolBps ?? 0) + (input.poolSide === "PatronPool" ? grantBps : 0),
      capitalPoolBps: (existing?.capitalPoolBps ?? 0) + (input.poolSide === "CapitalPool" ? grantBps : 0),
      totalVoteBps: resultingVoteBps,
    };
    this.holders.set(holderId, updated);
    this.recordAudit("issuePoolUnits", true, { holder: updated, poolSide: input.poolSide, grantBps });
    return { ok: true, state: this.getState(), holder: { ...updated } };
  }

  startOffering(track: OfferingTrack): TreasuryResult<{ track: OfferingTrack }> {
    if (track === "OfferingIdle") {
      return { ok: false, code: "INVALID_OFFERING_TRACK", reason: "Cannot start OfferingIdle.", state: this.getState() };
    }
    if (!rule152ConcurrentAllowed(this.state.offering, track)) {
      const reason = `SEC Rule 152 forbids starting ${track} while ${this.state.offering} is active.`;
      this.recordAudit("startOffering", false, { active: this.state.offering, requested: track }, "RULE_152_CONCURRENT_OFFERING");
      return { ok: false, code: "RULE_152_CONCURRENT_OFFERING", reason, state: this.getState() };
    }
    const ev: TreasuryEvent = { type: "startOffering", track };
    if (!canStartOffering(this.state, track) || !treasuryEnabled(this.state, ev)) {
      const reason = `SEC Rule 152 30-day cooldown must complete before starting ${track}.`;
      this.recordAudit("startOffering", false, { requested: track, cooldownClear: this.state.cooldownClear }, "RULE_152_COOLDOWN_ACTIVE");
      return { ok: false, code: "RULE_152_COOLDOWN_ACTIVE", reason, state: this.getState() };
    }
    this.state = stepTreasury(this.state, ev);
    this.offeringClosedAtMs = null;
    this.recordAudit("startOffering", true, { track });
    return { ok: true, state: this.getState(), track };
  }

  closeOffering(): TreasuryResult<{ closedAtMs: number }> {
    const ev: TreasuryEvent = { type: "closeOffering" };
    if (!canCloseOffering(this.state) || !treasuryEnabled(this.state, ev)) {
      const reason = "No active offering to close.";
      this.recordAudit("closeOffering", false, {}, "NO_ACTIVE_OFFERING");
      return { ok: false, code: "NO_ACTIVE_OFFERING", reason, state: this.getState() };
    }
    const previous = this.state.offering;
    this.state = stepTreasury(this.state, ev);
    this.offeringClosedAtMs = this.clock.now();
    this.recordAudit("closeOffering", true, { closedTrack: previous, closedAtMs: this.offeringClosedAtMs });
    return { ok: true, state: this.getState(), closedAtMs: this.offeringClosedAtMs };
  }

  completeCooldown(): TreasuryResult<{ elapsedDays: number }> {
    const elapsedDays = this.offeringClosedAtMs === null
      ? 0
      : Math.floor(Math.max(0, this.clock.now() - this.offeringClosedAtMs) / DAY);
    const ev: TreasuryEvent = { type: "completeRule152Cooldown", elapsedDays };
    if (!canCompleteRule152Cooldown(this.state, elapsedDays) || !treasuryEnabled(this.state, ev)) {
      const code = this.state.offering !== "OfferingIdle" ? "OFFERING_STILL_ACTIVE" : "RULE_152_COOLDOWN_INCOMPLETE";
      const reason =
        code === "OFFERING_STILL_ACTIVE"
          ? "Close the active offering before completing Rule 152 cooldown."
          : `Elapsed days (${elapsedDays}) is below Rule 152 minimum cooldown (${rule152CooldownDays} days).`;
      this.recordAudit("completeRule152Cooldown", false, { elapsedDays }, code);
      return { ok: false, code, reason, state: this.getState() };
    }
    this.state = stepTreasury(this.state, ev);
    this.recordAudit("completeRule152Cooldown", true, { elapsedDays });
    return { ok: true, state: this.getState(), elapsedDays };
  }

  projectRunway(input: RunwayProjectionInput): RunwayProjection {
    const asOfMs = this.clock.now();
    const cash = this.state.cashCents;
    const mau = this.state.mauCount;

    const project = (
      label: "bear" | "base" | "bull",
      monthlyMauGrowthPct: number,
      arpuMultiplier: number,
      cogsMultiplier: number,
    ): RunwayScenarioProjection => {
      const effArpu = Math.round(input.arpuCents * arpuMultiplier);
      const effCogs = Math.round(input.cogsPerMauCents * cogsMultiplier);
      const unitMargin = effArpu - effCogs;
      const month1Net = mau * unitMargin - Math.trunc(input.fixedMonthlyBurnCents);

      let simCash = cash;
      let simMau = mau;
      let runwayMonths: number | null = null;
      for (let m = 1; m <= 12; m += 1) {
        if (m > 1) {
          simMau = Math.max(0, Math.round(simMau * (1 + monthlyMauGrowthPct / 100)));
        }
        const net = simMau * unitMargin - Math.trunc(input.fixedMonthlyBurnCents);
        simCash += net;
        if (simCash <= 0 && runwayMonths === null) {
          runwayMonths = m;
        }
      }

      if (runwayMonths === null && month1Net < 0) {
        runwayMonths = Math.max(1, Math.floor(cash / Math.abs(month1Net)));
      }

      return {
        label,
        monthlyMauGrowthPct,
        monthlyNetCents: month1Net,
        selfSustaining: month1Net >= 0 && simCash > 0,
        runwayMonths: month1Net >= 0 && simCash > 0 ? null : runwayMonths,
        projectedCash12mCents: simCash,
      };
    };

    return {
      asOfMs,
      currentCashCents: cash,
      currentMau: mau,
      bear: project("bear", input.bearGrowthPct ?? -5, 0.85, 1.15),
      base: project("base", input.baseGrowthPct ?? 8, 1.0, 1.0),
      bull: project("bull", input.bullGrowthPct ?? 20, 1.15, 0.9),
    };
  }
}

/** Env-bound client for `/mock/corp/treasury/*` (`CORP_TREASURY_BASE_URL`). */
export class TreasuryHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  listAccounts(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "GET", "/accounts", undefined, pagination);
  }

  createTransfer(
    payload: {
      recipientId: string;
      recipientKind: "contractor" | "member" | "vendor";
      recipientCountry: string;
      rail: "stripe_connect_express" | "ach" | "mercury_treasury" | "intl_oss_stablecoin_opt_in";
      amountCents: number;
      contractorOptIn?: boolean;
      ossBounty?: boolean;
      memo?: string;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "POST", "/transfers", payload, reqOpts);
  }

  listTransfers(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "GET", "/transfers", undefined, pagination);
  }

  postLedgerEntry(
    payload:
      | { amountCents: number; memo?: string }
      | {
          kind: string;
          lines: readonly { account: string; debitCents: number; creditCents: number }[];
          memo?: string;
        },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "POST", "/ledger/entries", payload as Record<string, unknown>, reqOpts);
  }

  getLedger(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "GET", "/ledger", undefined, pagination);
  }

  createAssemblyProposal(payload: { title: string; summary?: string }, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "POST", "/assembly/proposals", payload, reqOpts);
  }

  listAssemblyProposals(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "GET", "/assembly/proposals", undefined, pagination);
  }

  castAssemblyVote(
    proposalId: string,
    payload: { memberId: string; memberAge: number; weightBps?: number; choice: "yes" | "no" | "abstain" },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "treasury",
      this.opts,
      "POST",
      `/assembly/proposals/${encodeURIComponent(proposalId)}/vote`,
      payload,
      reqOpts,
    );
  }

  openOffering(
    payload: { offeringType: "reg_d_506b" | "reg_d_506c" | "reg_cf" | "reg_a_plus"; title?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "POST", "/offerings", payload, reqOpts);
  }

  listOfferings(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "GET", "/offerings", undefined, pagination);
  }

  closeOffering(offeringId: string, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "POST", `/offerings/${encodeURIComponent(offeringId)}/close`, {}, reqOpts);
  }

  registerW9(
    payload: { recipientId: string; legalName: string; tinLast4: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "POST", "/tax/w9", payload, reqOpts);
  }

  get1099NecReport(): Promise<CorpHttpResponse> {
    return corpServiceRequest("treasury", this.opts, "GET", "/tax/1099-nec");
  }
}
