import { RealClock, type Clock } from "../../core/src/clock.ts";
import {
  attendeeLeadShareEligible,
  canActivateSponsorship,
  canCloseSponsorship,
  canCounterOfferSponsorship,
  canProposeSponsorship,
  canRecordAttendeeLeadShareOptIn,
  canSettleSponsorship,
  canVerifyFulfillment,
  coiValidForActivation,
  directEventCogsForCents,
  enabled as sponsorshipEnabled,
  eventDirectCogsPct,
  initial as initialSponsorshipDeal,
  inv as sponsorshipInv,
  minSponsorCohortK,
  sponsorVenueCompliant,
  step as stepSponsorship,
  type Event as SponsorshipEvent,
  type SponsorCategory,
  type SponsorPhase,
  type SponsorshipDeal,
  type SponsorVenueTier,
} from "../../core/src/generated/corpSponsorship.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { ADULT_AGE, AgeAuthority, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";
import type { SponsorshipSettlementBookingRecord, TreasuryEngine } from "./treasury.ts";

export {
  attendeeLeadShareEligible,
  coiValidForActivation,
  directEventCogsForCents,
  eventDirectCogsPct,
  minSponsorCohortK,
  sponsorshipInv,
  sponsorVenueCompliant,
  type SponsorCategory,
  type SponsorPhase,
  type SponsorshipDeal,
  type SponsorshipEvent,
  type SponsorVenueTier,
};

export const ALCOHOL_VENUE_MIN_AGE = 21;

const FORBIDDEN_PII_KEYS = new Set([
  "email",
  "emails",
  "phone",
  "phones",
  "phonenumber",
  "ssn",
  "fullname",
  "firstname",
  "lastname",
  "memberids",
  "userids",
  "handles",
  "address",
  "streetaddress",
  "dob",
  "birthdate",
  "dateofbirth",
]);

function countPiiFields(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + countPiiFields(item), 0);
  }
  let count = 0;
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const norm = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (FORBIDDEN_PII_KEYS.has(norm)) {
      count += 1;
    } else if (val && typeof val === "object") {
      count += countPiiFields(val);
    }
  }
  return count;
}

export interface SponsorCohortCard {
  cohortId: string;
  city: string;
  category: SponsorCategory;
  venueTier: SponsorVenueTier;
  cohortSize: number;
  hasMinorAttendees: boolean;
  summary: string;
  tags: readonly string[];
  createdAtMs: number;
}

export interface CreateCohortCardInput {
  cohortId?: string;
  city: string;
  category: SponsorCategory;
  venueTier: SponsorVenueTier;
  cohortSize: number;
  minMemberAge?: number;
  /** Optional individual attendee age evidences checked via AgeAuthority (youngest-reading-wins). */
  attendeeEvidences?: readonly AgeEvidence[];
  hasMinorAttendees?: boolean;
  /** Default false: minors are 100% barred from commercial sponsorships unless explicitly audited all-ages venue. */
  allowMinorAllAgesVenue?: boolean;
  summary: string;
  tags?: readonly string[];
  metadata?: Record<string, unknown>;
}

export interface NegotiationMessage {
  id: string;
  from: "agent" | "sponsor";
  kind: "proposal" | "counter_offer" | "message" | "accept" | "reject";
  amountCents?: number;
  text: string;
  atMs: number;
}

export interface CoiRecord {
  verified: boolean;
  expiresAtMs: number;
  hostLiquorCovered: boolean;
  policyId?: string;
  verifiedAtMs: number;
}

export interface ActivateDealOptions {
  contractSigned: boolean;
  coiVerified: boolean;
  coiExpiresAtMs: number;
  hostLiquorCovered?: boolean;
  coiPolicyId?: string;
  escrowDepositedCents?: number;
}

export interface AttendeeRsvpLeadShareInput {
  dealId: string;
  attendeeId: string;
  attendeeAge?: number;
  ageEvidence?: AgeEvidence;
  workEmail: string;
  /** Strictly off by default; must be explicitly true for an adult attendee to share their work email with the sponsor. */
  attendeeLeadShareOptIn?: boolean;
}

interface StoredAttendeeLeadShare {
  attendeeId: string;
  attendeeLeadShareOptIn: boolean;
  workEmail: string;
  recordedAtMs: number;
  countedInSpec: boolean;
}

export interface SponsorLeadShareRecap {
  dealId: string;
  sponsorName: string;
  eventName: string;
  totalRsvps: number;
  optedInCount: number;
  optedInLeads: readonly { attendeeId: string; workEmail: string; optedInAtMs: number }[];
  generatedAtMs: number;
}

export interface DealSettlementRecord {
  stripeInvoiceId: string;
  settledCents: number;
  directEventCogsCents: number;
  netMarginCents: number;
  bookedToTreasury: boolean;
  revenueLedgerEntryId?: string;
  cogsLedgerEntryId?: string | null;
  settledAtMs: number;
}

export interface SettleDealOptions {
  stripeInvoiceId?: string;
  treasury?: TreasuryEngine;
  activeMau?: number;
}

export interface ManagedSponsorshipDeal {
  dealId: string;
  cohortId: string;
  sponsorName: string;
  eventName: string;
  state: SponsorshipDeal;
  negotiatedAmountCents: number;
  escrowFunded: boolean;
  escrowDepositedCents: number;
  refundCents: number;
  coi?: CoiRecord;
  leadShareRsvpCount: number;
  leadShareOptInCount: number;
  settlement?: DealSettlementRecord;
  messages: NegotiationMessage[];
  proof?: {
    attendanceCount: number;
    mediaHashes: readonly string[];
    disclosureConfirmed: boolean;
    verifiedAtMs: number;
  };
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ProposeSponsorshipInput {
  dealId?: string;
  cohortId: string;
  sponsorName: string;
  eventName: string;
  escrowCents: number;
  rankBoostBps?: number;
  piiFieldsShared?: number;
  pitchText: string;
  sponsorContactEvidence?: AgeEvidence;
}

export type SponsorshipResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; reason: string; leakReasons?: readonly string[] };

export interface SponsorshipEngineOptions {
  clock?: Clock;
  ageAuthority?: AgeAuthority;
  leakGuard?: LeakGuard;
  treasury?: TreasuryEngine;
}

export class SponsorshipEngine {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly treasury?: TreasuryEngine;
  private readonly cohorts = new Map<string, SponsorCohortCard>();
  private readonly deals = new Map<string, ManagedSponsorshipDeal>();
  private readonly attendeeLeadShares = new Map<string, Map<string, StoredAttendeeLeadShare>>();
  private seq = 0;

  constructor(opts: SponsorshipEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
    this.treasury = opts.treasury;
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

  verifyInvariants(): boolean {
    for (const deal of this.deals.values()) {
      if (!sponsorshipInv(deal.state)) return false;
    }
    return true;
  }

  checkVenueFilter(
    hasMinorAttendees: boolean,
    venueTier: SponsorVenueTier,
    category: SponsorCategory,
  ): boolean {
    return sponsorVenueCompliant(hasMinorAttendees, venueTier, category);
  }

  getCohort(cohortId: string): SponsorCohortCard | undefined {
    const c = this.cohorts.get(cohortId);
    return c ? { ...c, tags: [...c.tags] } : undefined;
  }

  private cloneDeal(d: ManagedSponsorshipDeal): ManagedSponsorshipDeal {
    return {
      ...d,
      state: { ...d.state },
      ...(d.coi ? { coi: { ...d.coi } } : {}),
      ...(d.settlement ? { settlement: { ...d.settlement } } : {}),
      // Message and proof objects were shared: editing a returned message amount or the
      // proof attendance/hashes rewrote the stored deal settlement reads from.
      messages: d.messages.map((m) => ({ ...m })),
      ...(d.proof ? { proof: { ...d.proof, mediaHashes: [...d.proof.mediaHashes] } } : {}),
    };
  }

  getDeal(dealId: string): ManagedSponsorshipDeal | undefined {
    const d = this.deals.get(dealId);
    return d ? this.cloneDeal(d) : undefined;
  }

  listDeals(): ManagedSponsorshipDeal[] {
    return [...this.deals.values()].map((d) => this.cloneDeal(d));
  }

  createCohortCard(input: CreateCohortCardInput): SponsorshipResult<{ cohort: SponsorCohortCard }> {
    const k = Math.trunc(input.cohortSize);

    // Evaluate all attendee age evidences + minMemberAge through AgeAuthority (youngest-reading-wins).
    let youngestResolvedAge: number | null = null;
    let minorDetected = input.hasMinorAttendees === true;
    let barredOrConflict = false;
    let minorSignalDetected = false;

    if (input.attendeeEvidences && input.attendeeEvidences.length > 0) {
      for (const ev of input.attendeeEvidences) {
        const res = this.ageAuthority.resolve(ev);
        if (res.ageConflict || res.barred) {
          barredOrConflict = true;
        }
        if (res.minorSignalAt !== null) {
          minorSignalDetected = true;
        }
        if (res.isMinor) {
          minorDetected = true;
        }
        if (res.effectiveAge !== null && (youngestResolvedAge === null || res.effectiveAge < youngestResolvedAge)) {
          youngestResolvedAge = res.effectiveAge;
        }
      }
    }

    if (input.minMemberAge !== undefined) {
      const res = this.ageAuthority.resolve({ statedAge: input.minMemberAge });
      if (res.ageConflict || res.barred) {
        barredOrConflict = true;
      }
      if (res.minorSignalAt !== null) {
        minorSignalDetected = true;
      }
      if (res.isMinor) {
        minorDetected = true;
      }
      if (res.effectiveAge !== null && (youngestResolvedAge === null || res.effectiveAge < youngestResolvedAge)) {
        youngestResolvedAge = res.effectiveAge;
      }
    }

    if (barredOrConflict) {
      return {
        ok: false,
        code: "AGE_CONFLICT_BLOCKED",
        reason: "Attendee age conflict or bar detected by AgeAuthority.",
      };
    }

    if (minorSignalDetected && input.allowMinorAllAgesVenue !== true) {
      return {
        ok: false,
        code: "AGE_CONFLICT_BLOCKED",
        reason: "Attendee minor-safety signal detected by AgeAuthority.",
      };
    }

    if (minorDetected && input.allowMinorAllAgesVenue !== true) {
      return {
        ok: false,
        code: "MINOR_SPONSORSHIP_PROHIBITED",
        reason: "Minors are barred from commercial sponsorship cohorts.",
      };
    }

    // Strict 21+ alcohol venue gate.
    if (input.category === "SponsorAlcoholRestricted") {
      if (minorDetected || input.venueTier !== "VenueAdult21") {
        return {
          ok: false,
          code: "ALCOHOL_VENUE_21_REQUIRED",
          reason: "Alcohol-restricted sponsorships strictly require VenueAdult21 with zero minor or under-21 attendees.",
        };
      }
      if (youngestResolvedAge !== null && youngestResolvedAge < ALCOHOL_VENUE_MIN_AGE) {
        return {
          ok: false,
          code: "ALCOHOL_VENUE_21_REQUIRED",
          reason: `Alcohol-restricted venue requires all attendees aged >= ${ALCOHOL_VENUE_MIN_AGE} (youngest resolved: ${youngestResolvedAge}).`,
        };
      }
    }

    if (!sponsorVenueCompliant(minorDetected, input.venueTier, input.category)) {
      return {
        ok: false,
        code: "VENUE_AGE_INCOMPLIANT",
        reason: `Venue tier '${input.venueTier}' is incompatible with category '${input.category}' (minorPresent=${minorDetected}).`,
      };
    }

    if (!Number.isFinite(k) || k < minSponsorCohortK) {
      return {
        ok: false,
        code: "K_ANONYMITY_VIOLATION",
        reason: `Cohort size k=${k} is below the k >= ${minSponsorCohortK} anonymity floor.`,
      };
    }

    const piiFields = countPiiFields(input.metadata);
    if (piiFields > 0) {
      return {
        ok: false,
        code: "PII_PROHIBITED",
        reason: `Cohort card metadata contains ${piiFields} prohibited PII field(s).`,
      };
    }

    const leakReasons = this.leakGuard.check(`${input.summary} ${(input.tags ?? []).join(" ")}`);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Cohort card summary or tags failed LeakGuard screening.",
        leakReasons,
      };
    }

    const cohortId = input.cohortId ?? this.nextId("coh");
    const cohort: SponsorCohortCard = {
      cohortId,
      city: input.city,
      category: input.category,
      venueTier: input.venueTier,
      cohortSize: k,
      hasMinorAttendees: minorDetected,
      summary: input.summary,
      tags: [...(input.tags ?? [])],
      createdAtMs: this.clock.now(),
    };
    this.cohorts.set(cohortId, cohort);
    return { ok: true, cohort: { ...cohort, tags: [...cohort.tags] } };
  }

  proposeDeal(input: ProposeSponsorshipInput): SponsorshipResult<{ deal: ManagedSponsorshipDeal }> {
    const cohort = this.cohorts.get(input.cohortId);
    if (!cohort) {
      return {
        ok: false,
        code: "COHORT_NOT_FOUND",
        reason: `Unknown k-anonymous cohort '${input.cohortId}'.`,
      };
    }

    if (input.sponsorContactEvidence) {
      const minAge = cohort.category === "SponsorAlcoholRestricted" ? ALCOHOL_VENUE_MIN_AGE : ADULT_AGE;
      const contactCheck = this.ageAuthority.assertAdult(
        input.sponsorContactEvidence,
        "Sponsorship counterparty",
        minAge,
      );
      if (!contactCheck.ok) {
        return { ok: false, code: contactCheck.code, reason: contactCheck.reason };
      }
    }

    const leakReasons = this.leakGuard.check(input.pitchText);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Outbound sponsor pitch failed LeakGuard screening.",
        leakReasons,
      };
    }

    const rankBoostBps = Math.trunc(input.rankBoostBps ?? 0);
    const piiFieldsShared = Math.trunc(input.piiFieldsShared ?? 0);
    const escrowCents = Math.trunc(input.escrowCents);

    if (rankBoostBps !== 0) {
      return {
        ok: false,
        code: "PAY_TO_RANK_PROHIBITED",
        reason: "Sponsorships can never purchase organic rank boost (rankBoostBps must be 0).",
      };
    }
    if (piiFieldsShared !== 0) {
      return {
        ok: false,
        code: "PII_PROHIBITED",
        reason: "Sponsorships cannot expose member PII (piiFieldsShared must be 0).",
      };
    }

    const ev: SponsorshipEvent = {
      type: "proposeSponsorship",
      cohortSize: cohort.cohortSize,
      rankBoostBps,
      piiFieldsShared,
      hasMinorAttendees: cohort.hasMinorAttendees,
      venueTier: cohort.venueTier,
      category: cohort.category,
      escrowCents,
    };

    if (
      !canProposeSponsorship(
        initialSponsorshipDeal,
        ev.cohortSize,
        ev.rankBoostBps,
        ev.piiFieldsShared,
        ev.hasMinorAttendees,
        ev.venueTier,
        ev.category,
        ev.escrowCents,
      ) ||
      !sponsorshipEnabled(initialSponsorshipDeal, ev)
    ) {
      return {
        ok: false,
        code: "PROPOSAL_REJECTED",
        reason: "Sponsorship proposal violates formal invariants (k>=25, escrow>0, venue/age compliance).",
      };
    }

    // Re-proposing an existing deal id would discard its escrow, negotiation and settlement record.
    if (input.dealId !== undefined && this.deals.has(input.dealId)) {
      return {
        ok: false,
        code: "DUPLICATE_DEAL_ID",
        reason: `Sponsorship deal '${input.dealId}' already exists.`,
      };
    }

    const dealId = input.dealId ?? this.nextFreeId("deal", (id) => this.deals.has(id));
    const nextState = stepSponsorship(initialSponsorshipDeal, ev);
    const nowMs = this.clock.now();
    const deal: ManagedSponsorshipDeal = {
      dealId,
      cohortId: cohort.cohortId,
      sponsorName: input.sponsorName,
      eventName: input.eventName,
      state: nextState,
      negotiatedAmountCents: nextState.escrowCents,
      escrowFunded: false,
      escrowDepositedCents: 0,
      refundCents: 0,
      leadShareRsvpCount: 0,
      leadShareOptInCount: 0,
      messages: [
        {
          id: this.nextId("msg"),
          from: "agent",
          kind: "proposal",
          amountCents: nextState.escrowCents,
          text: input.pitchText,
          atMs: nowMs,
        },
      ],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.deals.set(dealId, deal);
    return { ok: true, deal: this.getDeal(dealId)! };
  }

  recordNegotiationMessage(
    dealId: string,
    msg: { from: "agent" | "sponsor"; kind: "counter_offer" | "message" | "accept" | "reject"; amountCents?: number; text: string },
  ): SponsorshipResult<{ deal: ManagedSponsorshipDeal }> {
    const deal = this.deals.get(dealId);
    if (!deal) {
      return { ok: false, code: "DEAL_NOT_FOUND", reason: `Unknown deal '${dealId}'.` };
    }
    if (
      deal.state.phase === "SponsorFulfilled" ||
      deal.state.phase === "SponsorSettled" ||
      deal.state.phase === "SponsorClosed"
    ) {
      return { ok: false, code: "DEAL_CLOSED", reason: `Deal is locked in phase ${deal.state.phase}.` };
    }

    // Run LeakGuard on EVERY outbound negotiation message.
    if (msg.from === "agent") {
      const leakReasons = this.leakGuard.check(msg.text);
      if (leakReasons.length > 0) {
        return {
          ok: false,
          code: "LEAK_BLOCKED",
          reason: "Outbound agent sponsorship negotiation message failed LeakGuard screening.",
          leakReasons,
        };
      }
    }

    if (msg.kind === "counter_offer") {
      const amt = Math.trunc(msg.amountCents ?? 0);
      if (amt <= 0) {
        return { ok: false, code: "INVALID_AMOUNT", reason: "Counter-offer amountCents must be positive." };
      }
      const ev: SponsorshipEvent = { type: "counterOfferSponsorship", counterAmountCents: amt };
      if (!canCounterOfferSponsorship(deal.state, amt) || !sponsorshipEnabled(deal.state, ev)) {
        return {
          ok: false,
          code: "COUNTER_OFFER_BLOCKED_AFTER_ACTIVATION",
          reason: `Counter-offers are only permitted in SponsorProposed phase (current: ${deal.state.phase}).`,
        };
      }
      deal.state = stepSponsorship(deal.state, ev);
      deal.negotiatedAmountCents = deal.state.escrowCents;
    } else if (msg.kind === "accept" && msg.amountCents !== undefined && Math.trunc(msg.amountCents) !== deal.state.escrowCents) {
      const amt = Math.trunc(msg.amountCents);
      if (amt <= 0) {
        return { ok: false, code: "INVALID_AMOUNT", reason: "Accepted amountCents must be positive." };
      }
      const ev: SponsorshipEvent = { type: "counterOfferSponsorship", counterAmountCents: amt };
      if (!canCounterOfferSponsorship(deal.state, amt) || !sponsorshipEnabled(deal.state, ev)) {
        return {
          ok: false,
          code: "COUNTER_OFFER_BLOCKED_AFTER_ACTIVATION",
          reason: `Cannot adjust escrow amount after activation (phase: ${deal.state.phase}).`,
        };
      }
      deal.state = stepSponsorship(deal.state, ev);
      deal.negotiatedAmountCents = deal.state.escrowCents;
    } else if (msg.kind === "reject") {
      if (canCloseSponsorship(deal.state)) {
        deal.state = stepSponsorship(deal.state, { type: "closeSponsorship" });
      }
    }

    const nowMs = this.clock.now();
    deal.messages.push({
      id: this.nextId("msg"),
      from: msg.from,
      kind: msg.kind,
      ...(msg.amountCents !== undefined ? { amountCents: Math.trunc(msg.amountCents) } : {}),
      text: msg.text,
      atMs: nowMs,
    });
    deal.updatedAtMs = nowMs;
    return { ok: true, deal: this.getDeal(dealId)! };
  }

  activateDeal(
    dealId: string,
    opts: ActivateDealOptions,
  ): SponsorshipResult<{ deal: ManagedSponsorshipDeal }> {
    const deal = this.deals.get(dealId);
    if (!deal) {
      return { ok: false, code: "DEAL_NOT_FOUND", reason: `Unknown deal '${dealId}'.` };
    }
    const nowMs = this.clock.now();
    const coiVerified = opts.coiVerified === true;
    const coiExpiresAtMs = Number.isFinite(opts.coiExpiresAtMs) ? Math.trunc(opts.coiExpiresAtMs) : 0;
    const hostLiquorCovered = opts.hostLiquorCovered === true;

    if (!coiVerified || !Number.isSafeInteger(coiExpiresAtMs) || coiExpiresAtMs <= nowMs) {
      return {
        ok: false,
        code: "COI_MISSING_OR_EXPIRED",
        reason: `Sponsorship activation requires a verified CGL COI expiring after current Clock time (${nowMs}ms).`,
      };
    }

    if (deal.state.category === "SponsorAlcoholRestricted" && !hostLiquorCovered) {
      return {
        ok: false,
        code: "COI_HOST_LIQUOR_REQUIRED",
        reason: "Alcohol-restricted venue sponsorships require verified Host Liquor Liability COI coverage.",
      };
    }

    if (!coiValidForActivation(deal.state.category, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) {
      return {
        ok: false,
        code: "COI_MISSING_OR_EXPIRED",
        reason: "Certificate of Insurance failed formal activation compliance check.",
      };
    }

    const ev: SponsorshipEvent = {
      type: "activateSponsorship",
      contractSigned: opts.contractSigned,
      coiVerified,
      coiExpiresAtMs,
      nowMs,
      hostLiquorCovered,
    };
    if (
      !canActivateSponsorship(
        deal.state,
        opts.contractSigned,
        coiVerified,
        coiExpiresAtMs,
        nowMs,
        hostLiquorCovered,
      ) ||
      !sponsorshipEnabled(deal.state, ev)
    ) {
      return {
        ok: false,
        code: "ACTIVATION_BLOCKED",
        reason: "Sponsorship activation requires SponsorProposed phase, signed contract, and verified non-expired COI.",
      };
    }
    const deposit = Math.trunc(opts.escrowDepositedCents ?? deal.state.escrowCents);
    if (!Number.isFinite(deposit) || deposit < deal.state.escrowCents) {
      return {
        ok: false,
        code: "INSUFFICIENT_ESCROW",
        reason: `Escrow deposit (${deposit}c) is below final negotiated escrow (${deal.state.escrowCents}c).`,
      };
    }
    deal.state = stepSponsorship(deal.state, ev);
    deal.escrowFunded = true;
    deal.escrowDepositedCents = deposit;
    deal.refundCents = Math.max(0, deposit - deal.state.escrowCents);
    deal.coi = {
      verified: true,
      expiresAtMs: coiExpiresAtMs,
      hostLiquorCovered,
      ...(opts.coiPolicyId ? { policyId: opts.coiPolicyId } : {}),
      verifiedAtMs: nowMs,
    };
    deal.updatedAtMs = nowMs;
    return { ok: true, deal: this.getDeal(dealId)! };
  }

  /**
   * Record an attendee RSVP's explicit off-by-default sponsor lead-share preference.
   * Minors and minor-accessible events are strictly barred; default-off attendees never leak PII.
   */
  recordAttendeeLeadShare(
    input: AttendeeRsvpLeadShareInput,
  ): SponsorshipResult<{ deal: ManagedSponsorshipDeal; optedIn: boolean }> {
    const dealId = input.dealId.trim();
    const deal = this.deals.get(dealId);
    if (!deal) {
      return { ok: false, code: "DEAL_NOT_FOUND", reason: `Unknown deal '${input.dealId}'.` };
    }

    const attendeeId = input.attendeeId.trim();
    if (!attendeeId) {
      return { ok: false, code: "INVALID_ATTENDEE", reason: "attendeeId must be non-empty." };
    }

    const optedIn = input.attendeeLeadShareOptIn === true;
    const existingDealMap = this.attendeeLeadShares.get(dealId);
    const existing = existingDealMap?.get(attendeeId);

    if (!optedIn && existingDealMap && existing !== undefined) {
      if (
        deal.state.phase !== "SponsorActive" &&
        deal.state.phase !== "SponsorFulfilled" &&
        deal.state.phase !== "SponsorSettled"
      ) {
        return {
          ok: false,
          code: "LEAD_SHARE_PHASE_INVALID",
          reason: `Attendee lead-share preferences cannot be updated while deal is in phase ${deal.state.phase}.`,
        };
      }
      const nowMs = this.clock.now();
      existingDealMap.set(attendeeId, {
        attendeeId,
        attendeeLeadShareOptIn: false,
        workEmail: "",
        recordedAtMs: nowMs,
        countedInSpec: existing.countedInSpec,
      });
      this.syncLeadShareCounts(deal, existingDealMap, nowMs);
      return { ok: true, deal: this.getDeal(dealId)!, optedIn: false };
    }

    if (deal.state.phase !== "SponsorActive" && deal.state.phase !== "SponsorFulfilled") {
      return {
        ok: false,
        code: "LEAD_SHARE_PHASE_INVALID",
        reason: `Attendee lead-share preferences can only be recorded while deal is active or fulfilled (current: ${deal.state.phase}).`,
      };
    }

    const minAge = deal.state.category === "SponsorAlcoholRestricted" ? ALCOHOL_VENUE_MIN_AGE : ADULT_AGE;
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: attendeeId, ...(input.attendeeAge !== undefined ? { statedAge: input.attendeeAge } : {}) },
      input.ageEvidence,
      "Sponsor attendee lead-share",
      minAge,
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_LEAD_SHARE_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason };
    }

    if (deal.state.hasMinorAttendees) {
      return {
        ok: false,
        code: "MINOR_LEAD_SHARE_PROHIBITED",
        reason: "Sponsor attendee lead-share is permanently disabled for any event with minor attendees.",
      };
    }

    const workEmail = input.workEmail.trim();
    if (optedIn && (!workEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(workEmail))) {
      return {
        ok: false,
        code: "INVALID_WORK_EMAIL",
        reason: "Explicit attendee lead-share opt-in requires a valid work email address.",
      };
    }

    let dealMap = existingDealMap;
    if (!dealMap) {
      dealMap = new Map<string, StoredAttendeeLeadShare>();
      this.attendeeLeadShares.set(dealId, dealMap);
    }

    const nowMs = this.clock.now();

    if (optedIn) {
      if (!attendeeLeadShareEligible(deal.state.hasMinorAttendees, false, true)) {
        return {
          ok: false,
          code: "LEAD_SHARE_INELIGIBLE",
          reason: "Attendee is not eligible for sponsor lead sharing.",
        };
      }
      if (!existing?.countedInSpec) {
        const ev: SponsorshipEvent = {
          type: "recordAttendeeLeadShareOptIn",
          attendeeIsMinor: false,
          attendeeLeadShareOptIn: true,
        };
        if (!canRecordAttendeeLeadShareOptIn(deal.state, false, true) || !sponsorshipEnabled(deal.state, ev)) {
          return {
            ok: false,
            code: "LEAD_SHARE_OPT_IN_REJECTED",
            reason: "Formal lead-share opt-in guard rejected this attendee.",
          };
        }
        deal.state = stepSponsorship(deal.state, ev);
      }
      dealMap.set(attendeeId, {
        attendeeId,
        attendeeLeadShareOptIn: true,
        workEmail,
        recordedAtMs: nowMs,
        countedInSpec: true,
      });
    } else {
      dealMap.set(attendeeId, {
        attendeeId,
        attendeeLeadShareOptIn: false,
        workEmail: "",
        recordedAtMs: nowMs,
        countedInSpec: false,
      });
    }

    this.syncLeadShareCounts(deal, dealMap, nowMs);
    return { ok: true, deal: this.getDeal(dealId)!, optedIn };
  }

  private syncLeadShareCounts(
    deal: ManagedSponsorshipDeal,
    dealMap: Map<string, StoredAttendeeLeadShare>,
    nowMs: number,
  ): void {
    deal.leadShareRsvpCount = dealMap.size;
    let activeOptInCount = 0;
    for (const rec of dealMap.values()) {
      if (rec.attendeeLeadShareOptIn) activeOptInCount += 1;
    }
    deal.leadShareOptInCount = activeOptInCount;
    deal.updatedAtMs = nowMs;
  }

  purgeAttendeeLeadShares(personId: string): number {
    const normalizedId = personId.trim();
    if (!normalizedId) return 0;
    let purged = 0;
    const nowMs = this.clock.now();
    for (const [dealId, dealMap] of this.attendeeLeadShares.entries()) {
      if (dealMap.delete(normalizedId)) {
        purged += 1;
        const deal = this.deals.get(dealId);
        if (deal) {
          this.syncLeadShareCounts(deal, dealMap, nowMs);
        }
      }
    }
    return purged;
  }

  /**
   * Export sponsor recap containing ONLY verified adult attendees who explicitly toggled
   * attendeeLeadShareOptIn === true. Attendees left default-off are never included.
   */
  exportOptInLeadShareRecap(rawDealId: string): SponsorshipResult<{ recap: SponsorLeadShareRecap }> {
    const dealId = rawDealId.trim();
    const deal = this.deals.get(dealId);
    if (!deal) {
      return { ok: false, code: "DEAL_NOT_FOUND", reason: `Unknown deal '${dealId}'.` };
    }
    if (deal.state.phase === "SponsorClosed") {
      return {
        ok: false,
        code: "DEAL_CLOSED",
        reason: `Cannot export attendee lead-share recap for closed deal '${dealId}'.`,
      };
    }
    const dealMap = this.attendeeLeadShares.get(dealId);
    const optedInLeads: { attendeeId: string; workEmail: string; optedInAtMs: number }[] = [];
    const minAge = deal.state.category === "SponsorAlcoholRestricted" ? ALCOHOL_VENUE_MIN_AGE : ADULT_AGE;
    if (dealMap && !deal.state.hasMinorAttendees) {
      for (const rec of dealMap.values()) {
        if (rec.attendeeLeadShareOptIn === true && rec.workEmail.length > 0) {
          const ageCheck = this.ageAuthority.assertAdultSubject(
            { personId: rec.attendeeId },
            undefined,
            "Sponsor attendee lead-share recap",
            minAge,
          );
          if (!ageCheck.ok) continue;
          optedInLeads.push({
            attendeeId: rec.attendeeId,
            workEmail: rec.workEmail,
            optedInAtMs: rec.recordedAtMs,
          });
        }
      }
    }
    return {
      ok: true,
      recap: {
        dealId: deal.dealId,
        sponsorName: deal.sponsorName,
        eventName: deal.eventName,
        totalRsvps: dealMap?.size ?? 0,
        optedInCount: optedInLeads.length,
        optedInLeads,
        generatedAtMs: this.clock.now(),
      },
    };
  }

  verifyFulfillment(
    dealId: string,
    proof: { attendanceCount: number; mediaHashes: readonly string[]; disclosureConfirmed: boolean },
  ): SponsorshipResult<{ deal: ManagedSponsorshipDeal }> {
    const deal = this.deals.get(dealId);
    if (!deal) {
      return { ok: false, code: "DEAL_NOT_FOUND", reason: `Unknown deal '${dealId}'.` };
    }
    const attendanceConfirmed = Number.isSafeInteger(proof.attendanceCount) && proof.attendanceCount > 0
      && proof.mediaHashes.length > 0 && proof.mediaHashes.every((h) => typeof h === "string" && h.trim().length > 0);
    const ev: SponsorshipEvent = {
      type: "verifyFulfillment",
      attendanceConfirmed,
      disclosureConfirmed: proof.disclosureConfirmed,
    };
    if (!canVerifyFulfillment(deal.state, attendanceConfirmed, proof.disclosureConfirmed) || !sponsorshipEnabled(deal.state, ev)) {
      return {
        ok: false,
        code: "FULFILLMENT_VERIFICATION_FAILED",
        reason: "Fulfillment verification requires active deal, attendance proof with media hashes, and sponsor disclosure.",
      };
    }
    const nowMs = this.clock.now();
    deal.state = stepSponsorship(deal.state, ev);
    deal.proof = {
      attendanceCount: Math.trunc(proof.attendanceCount),
      mediaHashes: [...proof.mediaHashes],
      disclosureConfirmed: proof.disclosureConfirmed,
      verifiedAtMs: nowMs,
    };
    deal.updatedAtMs = nowMs;
    return { ok: true, deal: this.getDeal(dealId)! };
  }

  settleDeal(
    dealId: string,
    opts: SettleDealOptions = {},
  ): SponsorshipResult<{
    deal: ManagedSponsorshipDeal;
    settledCents: number;
    directEventCogsCents: number;
    refundCents: number;
    stripeInvoiceId: string;
    treasuryBooking?: SponsorshipSettlementBookingRecord;
  }> {
    const deal = this.deals.get(dealId);
    if (!deal) {
      return { ok: false, code: "DEAL_NOT_FOUND", reason: `Unknown deal '${dealId}'.` };
    }
    const ev: SponsorshipEvent = { type: "settleSponsorship" };
    if (!canSettleSponsorship(deal.state) || !sponsorshipEnabled(deal.state, ev)) {
      return {
        ok: false,
        code: "PROOF_REQUIRED_BEFORE_SETTLEMENT",
        reason: "Escrow settlement requires verified fulfillment proof.",
      };
    }

    const settledAmountCents = deal.state.escrowCents;
    const directEventCogsCents = directEventCogsForCents(settledAmountCents);
    const stripeInvoiceId = opts.stripeInvoiceId?.trim() || `inv_sp_${deal.dealId}`;
    const targetTreasury = opts.treasury ?? this.treasury;

    let treasuryBooking: SponsorshipSettlementBookingRecord | undefined;
    if (targetTreasury) {
      const bookingRes = targetTreasury.bookSponsorshipSettlement({
        dealId: deal.dealId,
        sponsorName: deal.sponsorName,
        eventName: deal.eventName,
        stripeInvoiceId,
        settledCents: settledAmountCents,
        directEventCogsCents,
        activeMau: opts.activeMau,
      });
      if (!bookingRes.ok) {
        return {
          ok: false,
          code: bookingRes.code,
          reason: bookingRes.reason,
        };
      }
      treasuryBooking = bookingRes.booking;
    }

    const nowMs = this.clock.now();
    deal.state = stepSponsorship(deal.state, ev);
    deal.refundCents = Math.max(0, deal.escrowDepositedCents - deal.state.settledCents);
    deal.settlement = {
      stripeInvoiceId,
      settledCents: deal.state.settledCents,
      directEventCogsCents: deal.state.directEventCogsCents,
      netMarginCents: deal.state.settledCents - deal.state.directEventCogsCents,
      bookedToTreasury: Boolean(treasuryBooking),
      ...(treasuryBooking
        ? {
            revenueLedgerEntryId: treasuryBooking.revenueLedgerEntryId,
            cogsLedgerEntryId: treasuryBooking.cogsLedgerEntryId,
          }
        : {}),
      settledAtMs: nowMs,
    };
    deal.updatedAtMs = nowMs;
    return {
      ok: true,
      deal: this.getDeal(dealId)!,
      settledCents: deal.state.settledCents,
      directEventCogsCents: deal.state.directEventCogsCents,
      refundCents: deal.refundCents,
      stripeInvoiceId,
      ...(treasuryBooking ? { treasuryBooking } : {}),
    };
  }

  closeDeal(dealId: string): SponsorshipResult<{ deal: ManagedSponsorshipDeal }> {
    const deal = this.deals.get(dealId);
    if (!deal) {
      return { ok: false, code: "DEAL_NOT_FOUND", reason: `Unknown deal '${dealId}'.` };
    }
    const ev: SponsorshipEvent = { type: "closeSponsorship" };
    if (!canCloseSponsorship(deal.state) || !sponsorshipEnabled(deal.state, ev)) {
      return {
        ok: false,
        code: "CLOSE_NOT_ALLOWED",
        reason: `Cannot close deal in phase ${deal.state.phase}.`,
      };
    }
    deal.state = stepSponsorship(deal.state, ev);
    deal.updatedAtMs = this.clock.now();
    return { ok: true, deal: this.getDeal(dealId)! };
  }
}

/** Env-bound client for `/mock/corp/sponsorship/*` (`CORP_SPONSORSHIP_BASE_URL`). */
export class SponsorshipHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  createCohort(
    payload: {
      k: number;
      city: string;
      category: string;
      summary: string;
      tags?: readonly string[];
      includesMinors?: boolean;
      minAge?: number;
      [key: string]: unknown;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("sponsorship", this.opts, "POST", "/cohorts", payload, reqOpts);
  }

  listCohorts(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("sponsorship", this.opts, "GET", "/cohorts", undefined, pagination);
  }

  getCohort(cohortId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("sponsorship", this.opts, "GET", `/cohorts/${encodeURIComponent(cohortId)}`);
  }

  createProposal(
    payload: {
      cohortId: string;
      sponsorName: string;
      eventName: string;
      amountCents: number;
      deliverables?: readonly string[];
      pitchText?: string;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("sponsorship", this.opts, "POST", "/proposals", payload, reqOpts);
  }

  listProposals(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("sponsorship", this.opts, "GET", "/proposals", undefined, pagination);
  }

  getProposal(proposalId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("sponsorship", this.opts, "GET", `/proposals/${encodeURIComponent(proposalId)}`);
  }

  postMessage(
    proposalId: string,
    payload: { from: "agent" | "sponsor"; kind: "proposal" | "counter_offer" | "message" | "accept" | "reject"; amountCents?: number; text: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "sponsorship",
      this.opts,
      "POST",
      `/proposals/${encodeURIComponent(proposalId)}/messages`,
      payload,
      reqOpts,
    );
  }

  depositEscrow(proposalId: string, amountCents?: number, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "sponsorship",
      this.opts,
      "POST",
      `/proposals/${encodeURIComponent(proposalId)}/escrow`,
      amountCents !== undefined ? { amountCents } : {},
      reqOpts,
    );
  }

  submitProof(
    proposalId: string,
    payload: { attendanceCount: number; mediaHashes: readonly string[]; receiptUrl?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "sponsorship",
      this.opts,
      "POST",
      `/proposals/${encodeURIComponent(proposalId)}/proof`,
      payload,
      reqOpts,
    );
  }

  releaseEscrow(proposalId: string, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "sponsorship",
      this.opts,
      "POST",
      `/proposals/${encodeURIComponent(proposalId)}/release`,
      {},
      reqOpts,
    );
  }
}
