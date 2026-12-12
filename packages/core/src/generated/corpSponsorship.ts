// GENERATED from spec/corpSponsorship.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) */
export type SponsorPhase = "SponsorDraft" | "SponsorProposed" | "SponsorActive" | "SponsorFulfilled" | "SponsorSettled" | "SponsorClosed";
/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) */
export type SponsorVenueTier = "VenueAllAges" | "VenueAdult18" | "VenueAdult21";
/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) */
export type SponsorCategory = "SponsorAllAgesSafe" | "SponsorAdultGeneral" | "SponsorAlcoholRestricted";
/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) */
export interface SponsorshipDeal { phase: SponsorPhase; cohortSize: number; rankBoostBps: number; piiFieldsShared: number; hasMinorAttendees: boolean; venueTier: SponsorVenueTier; category: SponsorCategory; coiVerified: boolean; coiActiveAtActivation: boolean; attendeeLeadShareOptInCount: number; proofVerified: boolean; initialEscrowCents: number; escrowCents: number; settledCents: number; directEventCogsCents: number; counterOfferCount: number }

/** One variant per transition in the spec. */
export type Event =
  | { type: "proposeSponsorship"; cohortSize: number; rankBoostBps: number; piiFieldsShared: number; hasMinorAttendees: boolean; venueTier: SponsorVenueTier; category: SponsorCategory; escrowCents: number }
  | { type: "recordAttendeeLeadShareOptIn"; attendeeIsMinor: boolean; attendeeLeadShareOptIn: boolean }
  | { type: "counterOfferSponsorship"; counterAmountCents: number }
  | { type: "activateSponsorship"; contractSigned: boolean; coiVerified: boolean; coiExpiresAtMs: number; nowMs: number; hostLiquorCovered: boolean }
  | { type: "verifyFulfillment"; attendanceConfirmed: boolean; disclosureConfirmed: boolean }
  | { type: "settleSponsorship" }
  | { type: "closeSponsorship" };

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) */
export const minSponsorCohortK: number = 25;
/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) */
export const eventDirectCogsPct: number = 42;
/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) */
export const initial: SponsorshipDeal = { phase: "SponsorDraft", cohortSize: 0, rankBoostBps: 0, piiFieldsShared: 0, hasMinorAttendees: false, venueTier: "VenueAllAges", category: "SponsorAllAgesSafe", coiVerified: false, coiActiveAtActivation: false, attendeeLeadShareOptInCount: 0, proofVerified: false, initialEscrowCents: 0, escrowCents: 0, settledCents: 0, directEventCogsCents: 0, counterOfferCount: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SponsorshipDeal): boolean {
  return alwaysCohortAnonymityK25(current) && alwaysZeroPayToRankAndZeroPii(current) && alwaysVenueAndAgeCompliant(current) && alwaysActiveDealHasValidCoi(current) && alwaysLeadShareOptInExcludesMinors(current) && alwaysProofOnlyAfterFulfillment(current) && alwaysSettlementRequiresVerifiedProof(current) && alwaysDirectEventCogsBookedAt42Pct(current) && alwaysEscrowNonNegative(current);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function sponsorVenueCompliant(hasMinorAttendees: boolean, venueTier: SponsorVenueTier, category: SponsorCategory): boolean {
  return hasMinorAttendees ? venueTier === "VenueAllAges" && category === "SponsorAllAgesSafe" : (category === "SponsorAlcoholRestricted" ? venueTier === "VenueAdult21" : true);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function canProposeSponsorship(d: SponsorshipDeal, cohortSize: number, rankBoostBps: number, piiFieldsShared: number, hasMinorAttendees: boolean, venueTier: SponsorVenueTier, category: SponsorCategory, escrowCents: number): boolean {
  return d.phase === "SponsorDraft" && cohortSize >= minSponsorCohortK && rankBoostBps === 0 && piiFieldsShared === 0 && escrowCents > 0 && sponsorVenueCompliant(hasMinorAttendees, venueTier, category);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function proposeSponsorship(d: SponsorshipDeal, cohortSize: number, rankBoostBps: number, piiFieldsShared: number, hasMinorAttendees: boolean, venueTier: SponsorVenueTier, category: SponsorCategory, escrowCents: number): SponsorshipDeal {
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysCohortAnonymityK25(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysZeroPayToRankAndZeroPii(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysVenueAndAgeCompliant(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysActiveDealHasValidCoi(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysLeadShareOptInExcludesMinors(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysProofOnlyAfterFulfillment(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysSettlementRequiresVerifiedProof(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysDirectEventCogsBookedAt42Pct(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> alwaysEscrowNonNegative(\result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> stepCounterOfferOnlyWhileProposed(d, "proposeSponsorship", \result)
  //@ ensures (inv(d) && canProposeSponsorship(d, cohortSize, rankBoostBps, piiFieldsShared, hasMinorAttendees, venueTier, category, escrowCents)) ==> stepSettleFollowsVerifiedFulfillment(d, "proposeSponsorship", \result)
  return { ...d, phase: "SponsorProposed", cohortSize: cohortSize, rankBoostBps: rankBoostBps, piiFieldsShared: piiFieldsShared, hasMinorAttendees: hasMinorAttendees, venueTier: venueTier, category: category, coiVerified: false, coiActiveAtActivation: false, attendeeLeadShareOptInCount: 0, proofVerified: false, initialEscrowCents: escrowCents, escrowCents: escrowCents, settledCents: 0, directEventCogsCents: 0, counterOfferCount: 0 };
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysCohortAnonymityK25(d: SponsorshipDeal): boolean {
  return !(d.phase !== "SponsorDraft") || d.cohortSize >= minSponsorCohortK;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysZeroPayToRankAndZeroPii(d: SponsorshipDeal): boolean {
  return d.rankBoostBps === 0 && d.piiFieldsShared === 0;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysVenueAndAgeCompliant(d: SponsorshipDeal): boolean {
  return sponsorVenueCompliant(d.hasMinorAttendees, d.venueTier, d.category);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawSmallCohortRejected(cohortSize: number, hasMinorAttendees: boolean, venueTier: SponsorVenueTier, category: SponsorCategory, escrowCents: number): boolean {
  //@ ensures \result === true
  return !(cohortSize < minSponsorCohortK) || !canProposeSponsorship(initial, cohortSize, 0, 0, hasMinorAttendees, venueTier, category, escrowCents);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawPayToRankRejected(cohortSize: number, rankBoostBps: number, escrowCents: number): boolean {
  //@ ensures \result === true
  return !(rankBoostBps !== 0) || !canProposeSponsorship(initial, cohortSize, rankBoostBps, 0, false, "VenueAllAges", "SponsorAllAgesSafe", escrowCents);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawPiiExposureRejected(cohortSize: number, piiFieldsShared: number, escrowCents: number): boolean {
  //@ ensures \result === true
  return !(piiFieldsShared !== 0) || !canProposeSponsorship(initial, cohortSize, 0, piiFieldsShared, false, "VenueAllAges", "SponsorAllAgesSafe", escrowCents);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawMinorEventRequiresAllAgesVenueAndCategory(venueTier: SponsorVenueTier, category: SponsorCategory): boolean {
  //@ ensures \result === true
  return !(venueTier !== "VenueAllAges" || category !== "SponsorAllAgesSafe") || !sponsorVenueCompliant(true, venueTier, category);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawAlcoholRequiresAdult21Venue(hasMinorAttendees: boolean, venueTier: SponsorVenueTier): boolean {
  //@ ensures \result === true
  return !(hasMinorAttendees || venueTier !== "VenueAdult21") || !sponsorVenueCompliant(hasMinorAttendees, venueTier, "SponsorAlcoholRestricted");
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function coiValidForActivation(category: SponsorCategory, coiVerified: boolean, coiExpiresAtMs: number, nowMs: number, hostLiquorCovered: boolean): boolean {
  return coiVerified && coiExpiresAtMs > nowMs && (!(category === "SponsorAlcoholRestricted") || hostLiquorCovered);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function attendeeLeadShareEligible(hasMinorAttendees: boolean, attendeeIsMinor: boolean, attendeeLeadShareOptIn: boolean): boolean {
  return !hasMinorAttendees && !attendeeIsMinor && attendeeLeadShareOptIn;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function directEventCogsForCents(settledCents: number): number {
  return settledCents <= 0 ? 0 : quotient_corpSponsorship(exact_corpSponsorship(settledCents * eventDirectCogsPct), 100);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function canRecordAttendeeLeadShareOptIn(d: SponsorshipDeal, attendeeIsMinor: boolean, attendeeLeadShareOptIn: boolean): boolean {
  return (d.phase === "SponsorActive" || d.phase === "SponsorFulfilled") && attendeeLeadShareEligible(d.hasMinorAttendees, attendeeIsMinor, attendeeLeadShareOptIn);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function recordAttendeeLeadShareOptIn(d: SponsorshipDeal, attendeeIsMinor: boolean, attendeeLeadShareOptIn: boolean): SponsorshipDeal {
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysCohortAnonymityK25(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysZeroPayToRankAndZeroPii(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysVenueAndAgeCompliant(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysActiveDealHasValidCoi(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysLeadShareOptInExcludesMinors(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysProofOnlyAfterFulfillment(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysSettlementRequiresVerifiedProof(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysDirectEventCogsBookedAt42Pct(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> alwaysEscrowNonNegative(\result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> stepCounterOfferOnlyWhileProposed(d, "recordAttendeeLeadShareOptIn", \result)
  //@ ensures (inv(d) && canRecordAttendeeLeadShareOptIn(d, attendeeIsMinor, attendeeLeadShareOptIn)) ==> stepSettleFollowsVerifiedFulfillment(d, "recordAttendeeLeadShareOptIn", \result)
  return { ...d, attendeeLeadShareOptInCount: exact_corpSponsorship(d.attendeeLeadShareOptInCount + 1) };
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysActiveDealHasValidCoi(d: SponsorshipDeal): boolean {
  return !(d.phase === "SponsorActive" || d.phase === "SponsorFulfilled" || d.phase === "SponsorSettled") || (d.coiVerified && d.coiActiveAtActivation);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysLeadShareOptInExcludesMinors(d: SponsorshipDeal): boolean {
  return d.attendeeLeadShareOptInCount >= 0 && (!d.hasMinorAttendees || d.attendeeLeadShareOptInCount === 0);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawUnverifiedOrExpiredCoiBlocksActivation(category: SponsorCategory, coiVerified: boolean, coiExpiresAtMs: number, nowMs: number, hostLiquorCovered: boolean): boolean {
  //@ ensures \result === true
  return !(!coiVerified || coiExpiresAtMs <= nowMs) || !coiValidForActivation(category, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawAlcoholRequiresHostLiquorCoi(coiVerified: boolean, coiExpiresAtMs: number, nowMs: number): boolean {
  //@ ensures \result === true
  return !coiValidForActivation("SponsorAlcoholRestricted", coiVerified, coiExpiresAtMs, nowMs, false);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawDefaultOffAndMinorLeadShareBlocked(hasMinorAttendees: boolean, attendeeIsMinor: boolean, attendeeLeadShareOptIn: boolean): boolean {
  //@ ensures \result === true
  return !(hasMinorAttendees || attendeeIsMinor || !attendeeLeadShareOptIn) || !attendeeLeadShareEligible(hasMinorAttendees, attendeeIsMinor, attendeeLeadShareOptIn);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawDirectEventCogsMatches42Pct(settledCents: number): boolean {
  //@ ensures \result === true
  return !(settledCents > 0) || (directEventCogsForCents(settledCents) === quotient_corpSponsorship(exact_corpSponsorship(settledCents * 42), 100) && directEventCogsForCents(settledCents) >= 0 && directEventCogsForCents(settledCents) <= settledCents);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function sometimesAdultLeadShareOptInRecorded(d: SponsorshipDeal): boolean {
  return d.attendeeLeadShareOptInCount > 0 && !d.hasMinorAttendees;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function canCounterOfferSponsorship(d: SponsorshipDeal, counterAmountCents: number): boolean {
  return d.phase === "SponsorProposed" && counterAmountCents > 0;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function counterOfferSponsorship(d: SponsorshipDeal, counterAmountCents: number): SponsorshipDeal {
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysCohortAnonymityK25(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysZeroPayToRankAndZeroPii(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysVenueAndAgeCompliant(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysActiveDealHasValidCoi(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysLeadShareOptInExcludesMinors(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysProofOnlyAfterFulfillment(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysSettlementRequiresVerifiedProof(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysDirectEventCogsBookedAt42Pct(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> alwaysEscrowNonNegative(\result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> stepCounterOfferOnlyWhileProposed(d, "counterOfferSponsorship", \result)
  //@ ensures (inv(d) && canCounterOfferSponsorship(d, counterAmountCents)) ==> stepSettleFollowsVerifiedFulfillment(d, "counterOfferSponsorship", \result)
  return { ...d, escrowCents: counterAmountCents, counterOfferCount: exact_corpSponsorship(d.counterOfferCount + 1) };
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function canActivateSponsorship(d: SponsorshipDeal, contractSigned: boolean, coiVerified: boolean, coiExpiresAtMs: number, nowMs: number, hostLiquorCovered: boolean): boolean {
  return d.phase === "SponsorProposed" && contractSigned && coiValidForActivation(d.category, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered) && d.escrowCents > 0;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function activateSponsorship(d: SponsorshipDeal, contractSigned: boolean, coiVerified: boolean, coiExpiresAtMs: number, nowMs: number, hostLiquorCovered: boolean): SponsorshipDeal {
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysCohortAnonymityK25(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysZeroPayToRankAndZeroPii(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysVenueAndAgeCompliant(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysActiveDealHasValidCoi(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysLeadShareOptInExcludesMinors(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysProofOnlyAfterFulfillment(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysSettlementRequiresVerifiedProof(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysDirectEventCogsBookedAt42Pct(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> alwaysEscrowNonNegative(\result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> stepCounterOfferOnlyWhileProposed(d, "activateSponsorship", \result)
  //@ ensures (inv(d) && canActivateSponsorship(d, contractSigned, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)) ==> stepSettleFollowsVerifiedFulfillment(d, "activateSponsorship", \result)
  return { ...d, phase: "SponsorActive", coiVerified: true, coiActiveAtActivation: true };
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function canVerifyFulfillment(d: SponsorshipDeal, attendanceConfirmed: boolean, disclosureConfirmed: boolean): boolean {
  return d.phase === "SponsorActive" && attendanceConfirmed && disclosureConfirmed;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function verifyFulfillment(d: SponsorshipDeal, attendanceConfirmed: boolean, disclosureConfirmed: boolean): SponsorshipDeal {
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysCohortAnonymityK25(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysZeroPayToRankAndZeroPii(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysVenueAndAgeCompliant(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysActiveDealHasValidCoi(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysLeadShareOptInExcludesMinors(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysProofOnlyAfterFulfillment(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysSettlementRequiresVerifiedProof(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysDirectEventCogsBookedAt42Pct(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> alwaysEscrowNonNegative(\result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> stepCounterOfferOnlyWhileProposed(d, "verifyFulfillment", \result)
  //@ ensures (inv(d) && canVerifyFulfillment(d, attendanceConfirmed, disclosureConfirmed)) ==> stepSettleFollowsVerifiedFulfillment(d, "verifyFulfillment", \result)
  return { ...d, phase: "SponsorFulfilled", proofVerified: true };
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function canSettleSponsorship(d: SponsorshipDeal): boolean {
  return d.phase === "SponsorFulfilled" && d.proofVerified && d.escrowCents > 0;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function settleSponsorship(d: SponsorshipDeal): SponsorshipDeal {
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysCohortAnonymityK25(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysZeroPayToRankAndZeroPii(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysVenueAndAgeCompliant(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysActiveDealHasValidCoi(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysLeadShareOptInExcludesMinors(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysProofOnlyAfterFulfillment(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysSettlementRequiresVerifiedProof(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysDirectEventCogsBookedAt42Pct(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> alwaysEscrowNonNegative(\result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> stepCounterOfferOnlyWhileProposed(d, "settleSponsorship", \result)
  //@ ensures (inv(d) && canSettleSponsorship(d)) ==> stepSettleFollowsVerifiedFulfillment(d, "settleSponsorship", \result)
  return { ...d, phase: "SponsorSettled", settledCents: d.escrowCents, directEventCogsCents: directEventCogsForCents(d.escrowCents) };
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function canCloseSponsorship(d: SponsorshipDeal): boolean {
  return d.phase === "SponsorProposed" || d.phase === "SponsorActive";
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function closeSponsorship(d: SponsorshipDeal): SponsorshipDeal {
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysCohortAnonymityK25(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysZeroPayToRankAndZeroPii(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysVenueAndAgeCompliant(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysActiveDealHasValidCoi(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysLeadShareOptInExcludesMinors(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysProofOnlyAfterFulfillment(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysSettlementRequiresVerifiedProof(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysDirectEventCogsBookedAt42Pct(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> alwaysEscrowNonNegative(\result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> stepCounterOfferOnlyWhileProposed(d, "closeSponsorship", \result)
  //@ ensures (inv(d) && canCloseSponsorship(d)) ==> stepSettleFollowsVerifiedFulfillment(d, "closeSponsorship", \result)
  return { ...d, phase: "SponsorClosed", escrowCents: 0 };
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysProofOnlyAfterFulfillment(d: SponsorshipDeal): boolean {
  return !d.proofVerified || (d.phase === "SponsorFulfilled" || d.phase === "SponsorSettled");
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysSettlementRequiresVerifiedProof(d: SponsorshipDeal): boolean {
  return !(d.phase === "SponsorSettled" || d.settledCents > 0) || (d.proofVerified && d.phase === "SponsorSettled" && d.settledCents === d.escrowCents);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysDirectEventCogsBookedAt42Pct(d: SponsorshipDeal): boolean {
  return d.phase === "SponsorSettled" ? d.directEventCogsCents === directEventCogsForCents(d.settledCents) && d.directEventCogsCents >= 0 && d.directEventCogsCents <= d.settledCents : d.directEventCogsCents === 0;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function alwaysEscrowNonNegative(d: SponsorshipDeal): boolean {
  return d.initialEscrowCents >= 0 && d.escrowCents >= 0 && d.settledCents >= 0 && d.counterOfferCount >= 0 && (!(d.phase === "SponsorProposed" || d.phase === "SponsorActive" || d.phase === "SponsorFulfilled" || d.phase === "SponsorSettled") || d.escrowCents > 0);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function stepCounterOfferOnlyWhileProposed(before: SponsorshipDeal, via: string, after: SponsorshipDeal): boolean {
  return !(after.counterOfferCount > before.counterOfferCount) || (before.phase === "SponsorProposed" && after.phase === "SponsorProposed" && via === "counterOfferSponsorship");
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function stepSettleFollowsVerifiedFulfillment(before: SponsorshipDeal, via: string, after: SponsorshipDeal): boolean {
  return !(after.phase === "SponsorSettled") || (before.phase === "SponsorFulfilled" && before.proofVerified && after.settledCents === before.escrowCents && after.directEventCogsCents === directEventCogsForCents(before.escrowCents) && via === "settleSponsorship");
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function lawCounterOfferBlockedAfterActivation(counterAmountCents: number): boolean {
  //@ ensures \result === true
  return !canCounterOfferSponsorship(({ ...initial, phase: "SponsorActive", cohortSize: minSponsorCohortK, coiVerified: true, coiActiveAtActivation: true, initialEscrowCents: 50000, escrowCents: 50000 } as SponsorshipDeal), counterAmountCents);
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function sometimesSponsorSettled(d: SponsorshipDeal): boolean {
  return d.phase === "SponsorSettled";
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function sometimesCounterOfferedDealSettled(d: SponsorshipDeal): boolean {
  return d.phase === "SponsorSettled" && d.counterOfferCount > 0 && d.settledCents === d.escrowCents && d.settledCents !== d.initialEscrowCents;
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function sometimesAllAgesMinorSponsorSettled(d: SponsorshipDeal): boolean {
  return d.phase === "SponsorSettled" && d.hasMinorAttendees && d.venueTier === "VenueAllAges";
}

/** Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships / Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof (spec/corpSponsorship.md) @throws {never} */
//@ pure
export function sometimesSponsorClosed(d: SponsorshipDeal): boolean {
  return d.phase === "SponsorClosed";
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SponsorshipDeal, event: Event): boolean {
  if (event.type === "proposeSponsorship") return canProposeSponsorship(current, event.cohortSize, event.rankBoostBps, event.piiFieldsShared, event.hasMinorAttendees, event.venueTier, event.category, event.escrowCents);
  if (event.type === "recordAttendeeLeadShareOptIn") return canRecordAttendeeLeadShareOptIn(current, event.attendeeIsMinor, event.attendeeLeadShareOptIn);
  if (event.type === "counterOfferSponsorship") return canCounterOfferSponsorship(current, event.counterAmountCents);
  if (event.type === "activateSponsorship") return canActivateSponsorship(current, event.contractSigned, event.coiVerified, event.coiExpiresAtMs, event.nowMs, event.hostLiquorCovered);
  if (event.type === "verifyFulfillment") return canVerifyFulfillment(current, event.attendanceConfirmed, event.disclosureConfirmed);
  if (event.type === "settleSponsorship") return canSettleSponsorship(current);
  if (event.type === "closeSponsorship") return canCloseSponsorship(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SponsorshipDeal, event: Event): SponsorshipDeal {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "proposeSponsorship") return canProposeSponsorship(current, event.cohortSize, event.rankBoostBps, event.piiFieldsShared, event.hasMinorAttendees, event.venueTier, event.category, event.escrowCents) ? proposeSponsorship(current, event.cohortSize, event.rankBoostBps, event.piiFieldsShared, event.hasMinorAttendees, event.venueTier, event.category, event.escrowCents) : current;
  if (event.type === "recordAttendeeLeadShareOptIn") return canRecordAttendeeLeadShareOptIn(current, event.attendeeIsMinor, event.attendeeLeadShareOptIn) ? recordAttendeeLeadShareOptIn(current, event.attendeeIsMinor, event.attendeeLeadShareOptIn) : current;
  if (event.type === "counterOfferSponsorship") return canCounterOfferSponsorship(current, event.counterAmountCents) ? counterOfferSponsorship(current, event.counterAmountCents) : current;
  if (event.type === "activateSponsorship") return canActivateSponsorship(current, event.contractSigned, event.coiVerified, event.coiExpiresAtMs, event.nowMs, event.hostLiquorCovered) ? activateSponsorship(current, event.contractSigned, event.coiVerified, event.coiExpiresAtMs, event.nowMs, event.hostLiquorCovered) : current;
  if (event.type === "verifyFulfillment") return canVerifyFulfillment(current, event.attendanceConfirmed, event.disclosureConfirmed) ? verifyFulfillment(current, event.attendanceConfirmed, event.disclosureConfirmed) : current;
  if (event.type === "settleSponsorship") return canSettleSponsorship(current) ? settleSponsorship(current) : current;
  if (event.type === "closeSponsorship") return canCloseSponsorship(current) ? closeSponsorship(current) : current;
  return current;
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    if (type === "proposeSponsorship") { const r0 = Object.hasOwn(raw, "cohortSize") ? raw["cohortSize"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "rankBoostBps") ? raw["rankBoostBps"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "piiFieldsShared") ? raw["piiFieldsShared"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "hasMinorAttendees") ? raw["hasMinorAttendees"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "venueTier") ? raw["venueTier"] : undefined; const p4 = (r4 === "VenueAllAges" || r4 === "VenueAdult18" || r4 === "VenueAdult21") ? r4 : undefined; if (p4 === undefined) return undefined; const r5 = Object.hasOwn(raw, "category") ? raw["category"] : undefined; const p5 = (r5 === "SponsorAllAgesSafe" || r5 === "SponsorAdultGeneral" || r5 === "SponsorAlcoholRestricted") ? r5 : undefined; if (p5 === undefined) return undefined; const r6 = Object.hasOwn(raw, "escrowCents") ? raw["escrowCents"] : undefined; const p6 = typeof r6 === "number" && Number.isSafeInteger(r6) ? r6 + 0 : undefined; if (p6 === undefined) return undefined; return { type: "proposeSponsorship", cohortSize: p0, rankBoostBps: p1, piiFieldsShared: p2, hasMinorAttendees: p3, venueTier: p4, category: p5, escrowCents: p6 }; }
    if (type === "recordAttendeeLeadShareOptIn") { const r0 = Object.hasOwn(raw, "attendeeIsMinor") ? raw["attendeeIsMinor"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "attendeeLeadShareOptIn") ? raw["attendeeLeadShareOptIn"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordAttendeeLeadShareOptIn", attendeeIsMinor: p0, attendeeLeadShareOptIn: p1 }; }
    if (type === "counterOfferSponsorship") { const r0 = Object.hasOwn(raw, "counterAmountCents") ? raw["counterAmountCents"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "counterOfferSponsorship", counterAmountCents: p0 }; }
    if (type === "activateSponsorship") { const r0 = Object.hasOwn(raw, "contractSigned") ? raw["contractSigned"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "coiVerified") ? raw["coiVerified"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "coiExpiresAtMs") ? raw["coiExpiresAtMs"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "nowMs") ? raw["nowMs"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "hostLiquorCovered") ? raw["hostLiquorCovered"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "activateSponsorship", contractSigned: p0, coiVerified: p1, coiExpiresAtMs: p2, nowMs: p3, hostLiquorCovered: p4 }; }
    if (type === "verifyFulfillment") { const r0 = Object.hasOwn(raw, "attendanceConfirmed") ? raw["attendanceConfirmed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "disclosureConfirmed") ? raw["disclosureConfirmed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "verifyFulfillment", attendanceConfirmed: p0, disclosureConfirmed: p1 }; }
    if (type === "settleSponsorship") return { type: "settleSponsorship" };
    if (type === "closeSponsorship") return { type: "closeSponsorship" };
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): SponsorshipDeal | undefined {
  try {
    const parse_SponsorshipDeal = (v: unknown): SponsorshipDeal | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 16) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "SponsorDraft" || f0_r0 === "SponsorProposed" || f0_r0 === "SponsorActive" || f0_r0 === "SponsorFulfilled" || f0_r0 === "SponsorSettled" || f0_r0 === "SponsorClosed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "cohortSize") ? o0["cohortSize"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "rankBoostBps") ? o0["rankBoostBps"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "piiFieldsShared") ? o0["piiFieldsShared"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "hasMinorAttendees") ? o0["hasMinorAttendees"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "venueTier") ? o0["venueTier"] : undefined; const f0_v5 = (f0_r5 === "VenueAllAges" || f0_r5 === "VenueAdult18" || f0_r5 === "VenueAdult21") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "category") ? o0["category"] : undefined; const f0_v6 = (f0_r6 === "SponsorAllAgesSafe" || f0_r6 === "SponsorAdultGeneral" || f0_r6 === "SponsorAlcoholRestricted") ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "coiVerified") ? o0["coiVerified"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "coiActiveAtActivation") ? o0["coiActiveAtActivation"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "attendeeLeadShareOptInCount") ? o0["attendeeLeadShareOptInCount"] : undefined; const f0_v9 = typeof f0_r9 === "number" && Number.isSafeInteger(f0_r9) ? f0_r9 + 0 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "proofVerified") ? o0["proofVerified"] : undefined; const f0_v10 = typeof f0_r10 === "boolean" ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "initialEscrowCents") ? o0["initialEscrowCents"] : undefined; const f0_v11 = typeof f0_r11 === "number" && Number.isSafeInteger(f0_r11) ? f0_r11 + 0 : undefined; if (f0_v11 === undefined) return undefined; const f0_r12 = Object.hasOwn(o0, "escrowCents") ? o0["escrowCents"] : undefined; const f0_v12 = typeof f0_r12 === "number" && Number.isSafeInteger(f0_r12) ? f0_r12 + 0 : undefined; if (f0_v12 === undefined) return undefined; const f0_r13 = Object.hasOwn(o0, "settledCents") ? o0["settledCents"] : undefined; const f0_v13 = typeof f0_r13 === "number" && Number.isSafeInteger(f0_r13) ? f0_r13 + 0 : undefined; if (f0_v13 === undefined) return undefined; const f0_r14 = Object.hasOwn(o0, "directEventCogsCents") ? o0["directEventCogsCents"] : undefined; const f0_v14 = typeof f0_r14 === "number" && Number.isSafeInteger(f0_r14) ? f0_r14 + 0 : undefined; if (f0_v14 === undefined) return undefined; const f0_r15 = Object.hasOwn(o0, "counterOfferCount") ? o0["counterOfferCount"] : undefined; const f0_v15 = typeof f0_r15 === "number" && Number.isSafeInteger(f0_r15) ? f0_r15 + 0 : undefined; if (f0_v15 === undefined) return undefined; return { phase: f0_v0, cohortSize: f0_v1, rankBoostBps: f0_v2, piiFieldsShared: f0_v3, hasMinorAttendees: f0_v4, venueTier: f0_v5, category: f0_v6, coiVerified: f0_v7, coiActiveAtActivation: f0_v8, attendeeLeadShareOptInCount: f0_v9, proofVerified: f0_v10, initialEscrowCents: f0_v11, escrowCents: f0_v12, settledCents: f0_v13, directEventCogsCents: f0_v14, counterOfferCount: f0_v15 }; };
    const parsed: SponsorshipDeal | undefined = parse_SponsorshipDeal(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SponsorshipDeal {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpSponsorship(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_corpSponsorship(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError(`${a} cannot be divided by zero`);
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
