// GENERATED from spec/seedInvitation.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { memberInviteWindowMs as memberInvitation_memberInviteWindowMs, defaultMemberInviteCapacity as memberInvitation_defaultMemberInviteCapacity, memberInviteWithinWindow as memberInvitation_memberInviteWithinWindow, memberInviteSourceCurrent as memberInvitation_memberInviteSourceCurrent, memberMayRequestInvite as memberInvitation_memberMayRequestInvite, memberInviteRelationshipKnown as memberInvitation_memberInviteRelationshipKnown, memberInviteCanIssue as memberInvitation_memberInviteCanIssue, memberInviteUsesAllowance as memberInvitation_memberInviteUsesAllowance, lawMemberInviteNeedsAdult as memberInvitation_lawMemberInviteNeedsAdult, lawMemberInviteNeedsDirectRequest as memberInvitation_lawMemberInviteNeedsDirectRequest, lawUnavailableMemberInviteDoesNotSpend as memberInvitation_lawUnavailableMemberInviteDoesNotSpend, memberInviteDraftMs as memberInvitation_memberInviteDraftMs, memberInviteMaxMonths as memberInvitation_memberInviteMaxMonths, memberInviteDraftCurrent as memberInvitation_memberInviteDraftCurrent, memberInviteEvidenceValid as memberInvitation_memberInviteEvidenceValid, memberInviteConfirmationReady as memberInvitation_memberInviteConfirmationReady, lawMemberInviteRequiresConfirmation as memberInvitation_lawMemberInviteRequiresConfirmation, memberInviteBurstWindowMs as memberInvitation_memberInviteBurstWindowMs, memberInviteBurstPriorCount as memberInvitation_memberInviteBurstPriorCount, memberInviteWithinBurstWindow as memberInvitation_memberInviteWithinBurstWindow, memberInviteVouchWeak as memberInvitation_memberInviteVouchWeak, memberInviteBurst as memberInvitation_memberInviteBurst, memberInviteNeedsReview as memberInvitation_memberInviteNeedsReview, lawUnusualMemberInviteRequiresReview as memberInvitation_lawUnusualMemberInviteRequiresReview, memberInviteHeldLinkMayRelease as memberInvitation_memberInviteHeldLinkMayRelease, lawMemberInviteHeldLinkNeedsSignedApproval as memberInvitation_lawMemberInviteHeldLinkNeedsSignedApproval, memberInviteHeldLinkReleased as memberInvitation_memberInviteHeldLinkReleased, lawHeldMemberInviteNeedsApproval as memberInvitation_lawHeldMemberInviteNeedsApproval, memberInviteLinkCanBeShared as memberInvitation_memberInviteLinkCanBeShared, lawMemberInviteLinkNeedsDirectReply as memberInvitation_lawMemberInviteLinkNeedsDirectReply, memberInviteCanAttribute as memberInvitation_memberInviteCanAttribute, lawOldMemberInviteCannotBeAttributed as memberInvitation_lawOldMemberInviteCannotBeAttributed } from "./memberInvitation.ts";

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export type SeedInvitationPhase = "SeedUnissued" | "SeedIssued" | "SeedRedeemed" | "SeedClosed";
/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export interface SeedInvitation { phase: SeedInvitationPhase; issuedAt: number; vouchRetained: boolean }
/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export type SeedBatchDecision = "IssueSeedBatch" | "ReplaySeedBatch" | "RejectSeedBatch";
/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export interface SeedBatchFacts { appAdmin: boolean; stableActor: boolean; validCity: boolean; validRecipients: boolean; uniqueRecipients: boolean; entryCount: number; shortestVouchBytes: number; longestVouchBytes: number; batchNew: boolean; sameBatch: boolean; batchLive: boolean }
/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) */
export interface SeedRecipientFacts { exactApp: boolean; verifiedRecipient: boolean; recipientAllowed: boolean; unredeemed: boolean; issuedAt: number; now: number }
/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) */
export interface SeedRedemptionFacts { liveBinding: boolean; freshJoin: boolean; eligibleEnrollment: boolean; currentConsent: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "issueSeedInvitation"; batch: SeedBatchFacts; issuedAt: number }
  | { type: "redeemSeedInvitation"; recipient: SeedRecipientFacts; redemption: SeedRedemptionFacts }
  | { type: "closeSeedInvitation"; now: number; exactDecline: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/seedInvitation.md","transitions":{"issueSeedInvitation":"Story: Create the first cohort's invitations / A retry can return only the original live batch","redeemSeedInvitation":"Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation","closeSeedInvitation":"Story: Decide whether to join the cohort / Decline and expiry close the invitation"},"guards":{"issueSeedInvitation":"Story: Create the first cohort's invitations / A retry can return only the original live batch","redeemSeedInvitation":"Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation","closeSeedInvitation":"Story: Decide whether to join the cohort / Decline and expiry close the invitation"},"schemas":{"SeedInvitationPhase":"Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch","SeedInvitation":"Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch","SeedBatchDecision":"Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch","SeedBatchFacts":"Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch","SeedRecipientFacts":"Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation","SeedRedemptionFacts":"Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation"}};

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export const initial: SeedInvitation = { phase: "SeedUnissued", issuedAt: 0, vouchRetained: false };
/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export const seedInvitationBatchLimit: number = 100;
/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export const seedInvitationVouchByteLimit: number = 500;
/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) */
export const eligibleBatch: SeedBatchFacts = { appAdmin: true, stableActor: true, validCity: true, validRecipients: true, uniqueRecipients: true, entryCount: 2, shortestVouchBytes: 1, longestVouchBytes: 500, batchNew: true, sameBatch: false, batchLive: true };
/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) */
export const eligibleRecipient: SeedRecipientFacts = { exactApp: true, verifiedRecipient: true, recipientAllowed: true, unredeemed: true, issuedAt: 0, now: 1 };
/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) */
export const approvedRedemption: SeedRedemptionFacts = { liveBinding: true, freshJoin: true, eligibleEnrollment: true, currentConsent: true };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SeedInvitation): boolean {
  return alwaysOnlyIssuedSeedInvitationKeepsVouch(current) && alwaysIssuedSeedInvitationHasTimestamp(current);
}

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationCitySupported(city: string): boolean {
  return city === "nyc" || city === "sf";
}

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationBatchSizeAllowed(entryCount: number): boolean {
  return entryCount >= 1 && entryCount <= seedInvitationBatchLimit;
}

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationVouchSizeAllowed(bytes: number): boolean {
  return bytes >= 1 && bytes <= seedInvitationVouchByteLimit;
}

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationExpiresAt(issuedAt: number): number {
  return exact_seedInvitation(issuedAt + memberInvitation_memberInviteWindowMs);
}

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationBatchAuthorized(batch: SeedBatchFacts): boolean {
  return batch.appAdmin && batch.stableActor && batch.validCity && batch.validRecipients && batch.uniqueRecipients && seedInvitationBatchSizeAllowed(batch.entryCount) && seedInvitationVouchSizeAllowed(batch.shortestVouchBytes) && seedInvitationVouchSizeAllowed(batch.longestVouchBytes) && batch.shortestVouchBytes <= batch.longestVouchBytes;
}

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawSeedInvitationIssueNeedsOperator(batch: SeedBatchFacts): boolean {
  //@ ensures \result === true
  return !seedInvitationBatchAuthorized(batch) || (batch.appAdmin && batch.stableActor);
}

/** Story: Create the first cohort's invitations / Only an authorized app admin can issue an attributable batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawSeedInvitationBatchStaysInSizeLimits(batch: SeedBatchFacts): boolean {
  //@ ensures \result === true
  return !seedInvitationBatchAuthorized(batch) || (seedInvitationBatchSizeAllowed(batch.entryCount) && batch.shortestVouchBytes >= 1 && batch.shortestVouchBytes <= batch.longestVouchBytes && batch.longestVouchBytes <= seedInvitationVouchByteLimit);
}

/** Story: Create the first cohort's invitations / A retry can return only the original live batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationBatchReplayLive(issuedAt: number, expiresAt: number, now: number): boolean {
  return issuedAt >= 0 && issuedAt <= now && now < expiresAt;
}

/** Story: Create the first cohort's invitations / A retry can return only the original live batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationBatchDecision(batch: SeedBatchFacts): SeedBatchDecision {
  return !seedInvitationBatchAuthorized(batch) ? "RejectSeedBatch" : (batch.batchNew ? "IssueSeedBatch" : (batch.sameBatch && batch.batchLive ? "ReplaySeedBatch" : "RejectSeedBatch"));
}

/** Story: Create the first cohort's invitations / A retry can return only the original live batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function canIssueSeedInvitation(invite: SeedInvitation, batch: SeedBatchFacts, issuedAt: number): boolean {
  return invite.phase === "SeedUnissued" && issuedAt >= 0 && seedInvitationBatchDecision(batch) === "IssueSeedBatch";
}

/** Story: Create the first cohort's invitations / A retry can return only the original live batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function issueSeedInvitation(invite: SeedInvitation, batch: SeedBatchFacts, issuedAt: number): SeedInvitation {
  //@ ensures (inv(invite) && canIssueSeedInvitation(invite, batch, issuedAt)) ==> alwaysOnlyIssuedSeedInvitationKeepsVouch(\result)
  //@ ensures (inv(invite) && canIssueSeedInvitation(invite, batch, issuedAt)) ==> alwaysIssuedSeedInvitationHasTimestamp(\result)
  //@ ensures (inv(invite) && canIssueSeedInvitation(invite, batch, issuedAt)) ==> stepTerminalSeedInvitationDoesNotChange(invite, \result)
  //@ ensures (inv(invite) && canIssueSeedInvitation(invite, batch, issuedAt)) ==> stepExistingSeedInvitationKeepsIssueTime(invite, \result)
  return canIssueSeedInvitation(invite, batch, issuedAt) ? ({ phase: "SeedIssued", issuedAt: issuedAt, vouchRetained: true } as SeedInvitation) : invite;
}

/** Story: Create the first cohort's invitations / A retry can return only the original live batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawExistingSeedInvitationBatchCannotIssue(batch: SeedBatchFacts): boolean {
  //@ ensures \result === true
  return !(!batch.batchNew) || seedInvitationBatchDecision(batch) !== "IssueSeedBatch";
}

/** Story: Create the first cohort's invitations / A retry can return only the original live batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawSeedInvitationBatchReplayRequiresExactBatch(batch: SeedBatchFacts): boolean {
  //@ ensures \result === true
  return !(seedInvitationBatchDecision(batch) === "ReplaySeedBatch") || (!batch.batchNew && batch.sameBatch && batch.batchLive && seedInvitationBatchAuthorized(batch));
}

/** Story: Create the first cohort's invitations / A retry can return only the original live batch (spec/seedInvitation.md) @throws {never} */
//@ pure
export function sometimesSeedInvitationIssued(invite: SeedInvitation): boolean {
  return invite.phase === "SeedIssued";
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationRecipientCurrent(recipient: SeedRecipientFacts): boolean {
  return recipient.exactApp && recipient.verifiedRecipient && recipient.recipientAllowed && recipient.unredeemed && recipient.issuedAt >= 0 && memberInvitation_memberInviteWithinWindow(exact_seedInvitation(recipient.now - recipient.issuedAt));
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationMayRedeem(redemption: SeedRedemptionFacts): boolean {
  return redemption.liveBinding && redemption.freshJoin && redemption.eligibleEnrollment && redemption.currentConsent;
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function canRedeemSeedInvitation(invite: SeedInvitation, recipient: SeedRecipientFacts, redemption: SeedRedemptionFacts): boolean {
  return invite.phase === "SeedIssued" && invite.issuedAt === recipient.issuedAt && seedInvitationRecipientCurrent(recipient) && seedInvitationMayRedeem(redemption);
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function redeemSeedInvitation(invite: SeedInvitation, recipient: SeedRecipientFacts, redemption: SeedRedemptionFacts): SeedInvitation {
  //@ ensures (inv(invite) && canRedeemSeedInvitation(invite, recipient, redemption)) ==> alwaysOnlyIssuedSeedInvitationKeepsVouch(\result)
  //@ ensures (inv(invite) && canRedeemSeedInvitation(invite, recipient, redemption)) ==> alwaysIssuedSeedInvitationHasTimestamp(\result)
  //@ ensures (inv(invite) && canRedeemSeedInvitation(invite, recipient, redemption)) ==> stepTerminalSeedInvitationDoesNotChange(invite, \result)
  //@ ensures (inv(invite) && canRedeemSeedInvitation(invite, recipient, redemption)) ==> stepExistingSeedInvitationKeepsIssueTime(invite, \result)
  return canRedeemSeedInvitation(invite, recipient, redemption) ? ({ ...invite, phase: "SeedRedeemed", vouchRetained: false } as SeedInvitation) : invite;
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawSeedInvitationRequiresVerifiedAppRecipient(recipient: SeedRecipientFacts): boolean {
  //@ ensures \result === true
  return !seedInvitationRecipientCurrent(recipient) || (recipient.exactApp && recipient.verifiedRecipient && recipient.recipientAllowed && recipient.unredeemed);
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawSeedInvitationCannotResolveAfterExpiry(recipient: SeedRecipientFacts): boolean {
  //@ ensures \result === true
  return !(recipient.now >= seedInvitationExpiresAt(recipient.issuedAt)) || !seedInvitationRecipientCurrent(recipient);
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawSeedInvitationRedemptionRequiresNewEligibleJoin(redemption: SeedRedemptionFacts): boolean {
  //@ ensures \result === true
  return !seedInvitationMayRedeem(redemption) || (redemption.freshJoin && redemption.eligibleEnrollment && redemption.currentConsent);
}

/** Story: Decide whether to join the cohort / Only the verified recipient can spend a current invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function sometimesSeedInvitationRedeemed(invite: SeedInvitation): boolean {
  return invite.phase === "SeedRedeemed";
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function seedInvitationMayDecline(exactRecipient: boolean, open: boolean): boolean {
  return exactRecipient && open;
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function canCloseSeedInvitation(invite: SeedInvitation, now: number, exactDecline: boolean): boolean {
  return invite.phase === "SeedIssued" && (seedInvitationMayDecline(exactDecline, seedInvitationBatchReplayLive(invite.issuedAt, seedInvitationExpiresAt(invite.issuedAt), now)) || now >= seedInvitationExpiresAt(invite.issuedAt));
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function closeSeedInvitation(invite: SeedInvitation, now: number, exactDecline: boolean): SeedInvitation {
  //@ ensures (inv(invite) && canCloseSeedInvitation(invite, now, exactDecline)) ==> alwaysOnlyIssuedSeedInvitationKeepsVouch(\result)
  //@ ensures (inv(invite) && canCloseSeedInvitation(invite, now, exactDecline)) ==> alwaysIssuedSeedInvitationHasTimestamp(\result)
  //@ ensures (inv(invite) && canCloseSeedInvitation(invite, now, exactDecline)) ==> stepTerminalSeedInvitationDoesNotChange(invite, \result)
  //@ ensures (inv(invite) && canCloseSeedInvitation(invite, now, exactDecline)) ==> stepExistingSeedInvitationKeepsIssueTime(invite, \result)
  return canCloseSeedInvitation(invite, now, exactDecline) ? ({ ...invite, phase: "SeedClosed", vouchRetained: false } as SeedInvitation) : invite;
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function lawSeedInvitationDeclineOrExpiryClearsVouch(issuedAt: number, now: number, exactDecline: boolean): boolean {
  //@ ensures \result === true
  const local_0: SeedInvitation = { phase: "SeedIssued", issuedAt: issuedAt, vouchRetained: true };
  return !canCloseSeedInvitation(local_0, now, exactDecline) || !closeSeedInvitation(local_0, now, exactDecline).vouchRetained;
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function alwaysOnlyIssuedSeedInvitationKeepsVouch(invite: SeedInvitation): boolean {
  return invite.vouchRetained === (invite.phase === "SeedIssued");
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function alwaysIssuedSeedInvitationHasTimestamp(invite: SeedInvitation): boolean {
  return !(invite.phase !== "SeedUnissued") || invite.issuedAt >= 0;
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function stepTerminalSeedInvitationDoesNotChange(before: SeedInvitation, after: SeedInvitation): boolean {
  return !(before.phase === "SeedRedeemed" || before.phase === "SeedClosed") || equal_seedInvitation(after, before);
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function stepExistingSeedInvitationKeepsIssueTime(before: SeedInvitation, after: SeedInvitation): boolean {
  return !(before.phase !== "SeedUnissued") || after.issuedAt === before.issuedAt;
}

/** Story: Decide whether to join the cohort / Decline and expiry close the invitation (spec/seedInvitation.md) @throws {never} */
//@ pure
export function sometimesSeedInvitationClosed(invite: SeedInvitation): boolean {
  return invite.phase === "SeedClosed";
}

function adapter_field_seedInvitation(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SeedInvitation, event: Event): boolean {
  if (event.type === "issueSeedInvitation") return canIssueSeedInvitation(current, event.batch, event.issuedAt);
  if (event.type === "redeemSeedInvitation") return canRedeemSeedInvitation(current, event.recipient, event.redemption);
  if (event.type === "closeSeedInvitation") return canCloseSeedInvitation(current, event.now, event.exactDecline);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SeedInvitation, event: Event): SeedInvitation {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "issueSeedInvitation") return canIssueSeedInvitation(current, event.batch, event.issuedAt) ? issueSeedInvitation(current, event.batch, event.issuedAt) : current;
  if (event.type === "redeemSeedInvitation") return canRedeemSeedInvitation(current, event.recipient, event.redemption) ? redeemSeedInvitation(current, event.recipient, event.redemption) : current;
  if (event.type === "closeSeedInvitation") return canCloseSeedInvitation(current, event.now, event.exactDecline) ? closeSeedInvitation(current, event.now, event.exactDecline) : current;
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
    const parse_SeedBatchFacts = (v: unknown): SeedBatchFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "appAdmin") ? o0["appAdmin"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "stableActor") ? o0["stableActor"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "validCity") ? o0["validCity"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "validRecipients") ? o0["validRecipients"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "uniqueRecipients") ? o0["uniqueRecipients"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "entryCount") ? o0["entryCount"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "shortestVouchBytes") ? o0["shortestVouchBytes"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "longestVouchBytes") ? o0["longestVouchBytes"] : undefined; const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "batchNew") ? o0["batchNew"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "sameBatch") ? o0["sameBatch"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "batchLive") ? o0["batchLive"] : undefined; const f0_v10 = typeof f0_r10 === "boolean" ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; return { appAdmin: f0_v0, stableActor: f0_v1, validCity: f0_v2, validRecipients: f0_v3, uniqueRecipients: f0_v4, entryCount: f0_v5, shortestVouchBytes: f0_v6, longestVouchBytes: f0_v7, batchNew: f0_v8, sameBatch: f0_v9, batchLive: f0_v10 }; };
    const parse_SeedRecipientFacts = (v: unknown): SeedRecipientFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "exactApp") ? o0["exactApp"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "verifiedRecipient") ? o0["verifiedRecipient"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "recipientAllowed") ? o0["recipientAllowed"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "unredeemed") ? o0["unredeemed"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "issuedAt") ? o0["issuedAt"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "now") ? o0["now"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; return { exactApp: f0_v0, verifiedRecipient: f0_v1, recipientAllowed: f0_v2, unredeemed: f0_v3, issuedAt: f0_v4, now: f0_v5 }; };
    const parse_SeedRedemptionFacts = (v: unknown): SeedRedemptionFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "liveBinding") ? o0["liveBinding"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "freshJoin") ? o0["freshJoin"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "eligibleEnrollment") ? o0["eligibleEnrollment"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "currentConsent") ? o0["currentConsent"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { liveBinding: f0_v0, freshJoin: f0_v1, eligibleEnrollment: f0_v2, currentConsent: f0_v3 }; };
    if (type === "issueSeedInvitation") { const r0 = Object.hasOwn(raw, "batch") ? raw["batch"] : undefined; const p0 = parse_SeedBatchFacts(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "issuedAt") ? raw["issuedAt"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "issueSeedInvitation", batch: p0, issuedAt: p1 }; }
    if (type === "redeemSeedInvitation") { const r0 = Object.hasOwn(raw, "recipient") ? raw["recipient"] : undefined; const p0 = parse_SeedRecipientFacts(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "redemption") ? raw["redemption"] : undefined; const p1 = parse_SeedRedemptionFacts(r1); if (p1 === undefined) return undefined; return { type: "redeemSeedInvitation", recipient: p0, redemption: p1 }; }
    if (type === "closeSeedInvitation") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "exactDecline") ? raw["exactDecline"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "closeSeedInvitation", now: p0, exactDecline: p1 }; }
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
export function parseState(x: unknown): SeedInvitation | undefined {
  try {
    const parse_SeedInvitation = (v: unknown): SeedInvitation | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_seedInvitation(o0, "phase"); const f0_v0 = (f0_r0 === "SeedUnissued" || f0_r0 === "SeedIssued" || f0_r0 === "SeedRedeemed" || f0_r0 === "SeedClosed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_seedInvitation(o0, "issuedAt"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_seedInvitation(o0, "vouchRetained"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, issuedAt: f0_v1, vouchRetained: f0_v2 }; };
    const parsed: SeedInvitation | undefined = parse_SeedInvitation(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SeedInvitation {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_seedInvitation(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_seedInvitation(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_seedInvitation(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_seedInvitation((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
