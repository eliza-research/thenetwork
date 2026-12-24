// GENERATED from spec/expectedMemberInvitation.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { memberInviteWindowMs as memberInvitation_memberInviteWindowMs, defaultMemberInviteCapacity as memberInvitation_defaultMemberInviteCapacity, memberInviteWithinWindow as memberInvitation_memberInviteWithinWindow, memberInviteSourceCurrent as memberInvitation_memberInviteSourceCurrent, memberMayRequestInvite as memberInvitation_memberMayRequestInvite, memberInviteRelationshipKnown as memberInvitation_memberInviteRelationshipKnown, memberInviteCanIssue as memberInvitation_memberInviteCanIssue, memberInviteUsesAllowance as memberInvitation_memberInviteUsesAllowance, lawMemberInviteNeedsAdult as memberInvitation_lawMemberInviteNeedsAdult, lawMemberInviteNeedsDirectRequest as memberInvitation_lawMemberInviteNeedsDirectRequest, lawUnavailableMemberInviteDoesNotSpend as memberInvitation_lawUnavailableMemberInviteDoesNotSpend, memberInviteDraftMs as memberInvitation_memberInviteDraftMs, memberInviteMaxMonths as memberInvitation_memberInviteMaxMonths, memberInviteDraftCurrent as memberInvitation_memberInviteDraftCurrent, memberInviteEvidenceValid as memberInvitation_memberInviteEvidenceValid, memberInviteConfirmationReady as memberInvitation_memberInviteConfirmationReady, lawMemberInviteRequiresConfirmation as memberInvitation_lawMemberInviteRequiresConfirmation, memberInviteBurstWindowMs as memberInvitation_memberInviteBurstWindowMs, memberInviteBurstPriorCount as memberInvitation_memberInviteBurstPriorCount, memberInviteWithinBurstWindow as memberInvitation_memberInviteWithinBurstWindow, memberInviteVouchWeak as memberInvitation_memberInviteVouchWeak, memberInviteBurst as memberInvitation_memberInviteBurst, memberInviteNeedsReview as memberInvitation_memberInviteNeedsReview, lawUnusualMemberInviteRequiresReview as memberInvitation_lawUnusualMemberInviteRequiresReview, memberInviteHeldLinkMayRelease as memberInvitation_memberInviteHeldLinkMayRelease, lawMemberInviteHeldLinkNeedsSignedApproval as memberInvitation_lawMemberInviteHeldLinkNeedsSignedApproval, memberInviteHeldLinkReleased as memberInvitation_memberInviteHeldLinkReleased, lawHeldMemberInviteNeedsApproval as memberInvitation_lawHeldMemberInviteNeedsApproval, memberInviteLinkCanBeShared as memberInvitation_memberInviteLinkCanBeShared, lawMemberInviteLinkNeedsDirectReply as memberInvitation_lawMemberInviteLinkNeedsDirectReply, memberInviteCanAttribute as memberInvitation_memberInviteCanAttribute, lawOldMemberInviteCannotBeAttributed as memberInvitation_lawOldMemberInviteCannotBeAttributed } from "./memberInvitation.ts";

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) */
export type ExpectedInvitePhase = "Unissued" | "Queued" | "Attempted" | "Retryable" | "Delivered" | "Redeemed" | "Closed";
/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) */
export interface ExpectedInvite { phase: ExpectedInvitePhase; expiresAt: number; deliveries: number }
/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) */
export interface ExpectedInviteRequestFacts { direct: boolean; confirmedExpected: boolean; exactTarget: boolean; distinctRecipient: boolean; issuerCurrent: boolean; reviewClear: boolean; recipientAllowed: boolean; firstContact: boolean; transportAvailable: boolean; challengeCurrent: boolean; now: number; expiresAt: number }
/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) */
export interface ExpectedInviteDispatchFacts { queued: boolean; issuerCurrent: boolean; recipientAllowed: boolean; exactPayload: boolean; now: number; expiresAt: number }
/** Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept (spec/expectedMemberInvitation.md) */
export interface ExpectedInviteAcceptanceFacts { exactApp: boolean; verifiedRecipient: boolean; unredeemed: boolean; issuerCurrent: boolean; recipientAllowed: boolean; now: number; expiresAt: number }
/** Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation (spec/expectedMemberInvitation.md) */
export type ExpectedInviteContactStartedExpectedInvitePhase = Extract<ExpectedInvitePhase, "Attempted" | "Delivered">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "stageExpectedInvite"; request: ExpectedInviteRequestFacts }
  | { type: "dispatchExpectedInvite"; now: number; issuerCurrent: boolean; recipientAllowed: boolean; exactPayload: boolean }
  | { type: "recordExpectedInviteReceipt"; exactPositiveReceipt: boolean }
  | { type: "requeueExpectedInvite"; neverAdmitted: boolean; sameKey: boolean }
  | { type: "acceptExpectedInvite"; now: number; exactApp: boolean; verifiedRecipient: boolean; issuerCurrent: boolean; recipientAllowed: boolean }
  | { type: "closeExpectedInvite"; now: number; invalidated: boolean; exactRecipientDeclined: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/expectedMemberInvitation.md","transitions":{"stageExpectedInvite":"Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue","dispatchExpectedInvite":"Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient","recordExpectedInviteReceipt":"Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient","requeueExpectedInvite":"Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient","acceptExpectedInvite":"Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept","closeExpectedInvite":"Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation"},"guards":{"stageExpectedInvite":"Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue","dispatchExpectedInvite":"Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient","recordExpectedInviteReceipt":"Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient","requeueExpectedInvite":"Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient","acceptExpectedInvite":"Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept","closeExpectedInvite":"Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation"},"schemas":{"ExpectedInvitePhase":"Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue","ExpectedInvite":"Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue","ExpectedInviteRequestFacts":"Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue","ExpectedInviteDispatchFacts":"Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient","ExpectedInviteAcceptanceFacts":"Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept","ExpectedInviteContactStartedExpectedInvitePhase":"Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation"}};

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) */
export const initial: ExpectedInvite = { phase: "Unissued", expiresAt: 0, deliveries: 0 };
/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) */
export const eligibleRequest: ExpectedInviteRequestFacts = { direct: true, confirmedExpected: true, exactTarget: true, distinctRecipient: true, issuerCurrent: true, reviewClear: true, recipientAllowed: true, firstContact: true, transportAvailable: true, challengeCurrent: true, now: 0, expiresAt: 100 };
/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) */
export const eligibleDispatch: ExpectedInviteDispatchFacts = { queued: true, issuerCurrent: true, recipientAllowed: true, exactPayload: true, now: 0, expiresAt: 100 };
/** Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept (spec/expectedMemberInvitation.md) */
export const eligibleAcceptance: ExpectedInviteAcceptanceFacts = { exactApp: true, verifiedRecipient: true, unredeemed: true, issuerCurrent: true, recipientAllowed: true, now: 0, expiresAt: 100 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ExpectedInvite): boolean {
  return alwaysExpectedInviteDeliveriesAtMostOne(current) && alwaysUnclaimedExpectedInviteHasNoDelivery(current) && alwaysOnlyAClaimedInviteCanHaveAReceipt(current);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteLive(now: number, expiresAt: number): boolean {
  return now >= 0 && now < expiresAt;
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteChallengeCurrent(issuedAt: number, now: number): boolean {
  return memberInvitation_memberInviteDraftCurrent(exact_expectedMemberInvitation(now - issuedAt));
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteChallengeLive(issuedAt: number, now: number, expiresAt: number): boolean {
  return expectedInviteChallengeCurrent(issuedAt, now) && expectedInviteLive(now, expiresAt);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteChallengeCanReplay(transportAvailable: boolean, awaitingConfirmation: boolean, exactDraft: boolean, issuedAt: number, now: number, expiresAt: number): boolean {
  return transportAvailable && awaitingConfirmation && exactDraft && expectedInviteChallengeLive(issuedAt, now, expiresAt);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawUnavailableTransportCannotReplay(approvalPending: boolean, exactDraft: boolean, issuedAt: number, now: number, expiresAt: number): boolean {
  //@ ensures \result === true
  return !expectedInviteChallengeCanReplay(false, approvalPending, exactDraft, issuedAt, now, expiresAt);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteMayStage(request: ExpectedInviteRequestFacts): boolean {
  return request.direct && request.confirmedExpected && request.exactTarget && request.distinctRecipient && request.issuerCurrent && request.reviewClear && request.recipientAllowed && request.firstContact && request.transportAvailable && request.challengeCurrent && expectedInviteLive(request.now, request.expiresAt);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function canStageExpectedInvite(invite: ExpectedInvite, request: ExpectedInviteRequestFacts): boolean {
  return invite.phase === "Unissued" && expectedInviteMayStage(request);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function stageExpectedInvite(invite: ExpectedInvite, request: ExpectedInviteRequestFacts): ExpectedInvite {
  //@ ensures (inv(invite) && canStageExpectedInvite(invite, request)) ==> alwaysExpectedInviteDeliveriesAtMostOne(\result)
  //@ ensures (inv(invite) && canStageExpectedInvite(invite, request)) ==> alwaysUnclaimedExpectedInviteHasNoDelivery(\result)
  //@ ensures (inv(invite) && canStageExpectedInvite(invite, request)) ==> alwaysOnlyAClaimedInviteCanHaveAReceipt(\result)
  //@ ensures (inv(invite) && canStageExpectedInvite(invite, request)) ==> stepExpectedInviteDeliveriesNeverGoBack(invite, \result)
  //@ ensures (inv(invite) && canStageExpectedInvite(invite, request)) ==> stepExpectedInviteTerminalStatesStayClosed(invite, \result)
  return canStageExpectedInvite(invite, request) ? ({ phase: "Queued", expiresAt: request.expiresAt, deliveries: 0 } as ExpectedInvite) : invite;
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawExpectedInviteNeedsExactConfirmation(request: ExpectedInviteRequestFacts): boolean {
  //@ ensures \result === true
  return !expectedInviteMayStage(request) || (request.direct && request.confirmedExpected && request.exactTarget && request.distinctRecipient);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawExpectedInviteNeedsCurrentReview(request: ExpectedInviteRequestFacts): boolean {
  //@ ensures \result === true
  return !expectedInviteMayStage(request) || (request.issuerCurrent && request.reviewClear);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawExpectedInviteNeedsAnEligibleFirstContact(request: ExpectedInviteRequestFacts): boolean {
  //@ ensures \result === true
  return !expectedInviteMayStage(request) || (request.recipientAllowed && request.firstContact);
}

/** Story: Send an invitation that the recipient expects / Only a confirmed expected invitation can enter the shared line queue (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawExpectedInviteNeedsLiveTransportAndChallenge(request: ExpectedInviteRequestFacts): boolean {
  //@ ensures \result === true
  return !expectedInviteMayStage(request) || (request.transportAvailable && request.challengeCurrent);
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteMayDispatch(dispatch: ExpectedInviteDispatchFacts): boolean {
  return dispatch.queued && dispatch.issuerCurrent && dispatch.recipientAllowed && dispatch.exactPayload && expectedInviteLive(dispatch.now, dispatch.expiresAt);
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function canDispatchExpectedInvite(invite: ExpectedInvite, now: number, issuerCurrent: boolean, recipientAllowed: boolean, exactPayload: boolean): boolean {
  return expectedInviteMayDispatch(({ queued: invite.phase === "Queued" || invite.phase === "Retryable", issuerCurrent: issuerCurrent, recipientAllowed: recipientAllowed, exactPayload: exactPayload, now: now, expiresAt: invite.expiresAt } as ExpectedInviteDispatchFacts));
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function dispatchExpectedInvite(invite: ExpectedInvite, now: number, issuerCurrent: boolean, recipientAllowed: boolean, exactPayload: boolean): ExpectedInvite {
  //@ ensures (inv(invite) && canDispatchExpectedInvite(invite, now, issuerCurrent, recipientAllowed, exactPayload)) ==> alwaysExpectedInviteDeliveriesAtMostOne(\result)
  //@ ensures (inv(invite) && canDispatchExpectedInvite(invite, now, issuerCurrent, recipientAllowed, exactPayload)) ==> alwaysUnclaimedExpectedInviteHasNoDelivery(\result)
  //@ ensures (inv(invite) && canDispatchExpectedInvite(invite, now, issuerCurrent, recipientAllowed, exactPayload)) ==> alwaysOnlyAClaimedInviteCanHaveAReceipt(\result)
  //@ ensures (inv(invite) && canDispatchExpectedInvite(invite, now, issuerCurrent, recipientAllowed, exactPayload)) ==> stepExpectedInviteDeliveriesNeverGoBack(invite, \result)
  //@ ensures (inv(invite) && canDispatchExpectedInvite(invite, now, issuerCurrent, recipientAllowed, exactPayload)) ==> stepExpectedInviteTerminalStatesStayClosed(invite, \result)
  return canDispatchExpectedInvite(invite, now, issuerCurrent, recipientAllowed, exactPayload) ? ({ ...invite, phase: "Attempted", deliveries: 1 } as ExpectedInvite) : invite;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function canRecordExpectedInviteReceipt(invite: ExpectedInvite, exactPositiveReceipt: boolean): boolean {
  return invite.phase === "Attempted" && exactPositiveReceipt;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function recordExpectedInviteReceipt(invite: ExpectedInvite, exactPositiveReceipt: boolean): ExpectedInvite {
  //@ ensures (inv(invite) && canRecordExpectedInviteReceipt(invite, exactPositiveReceipt)) ==> alwaysExpectedInviteDeliveriesAtMostOne(\result)
  //@ ensures (inv(invite) && canRecordExpectedInviteReceipt(invite, exactPositiveReceipt)) ==> alwaysUnclaimedExpectedInviteHasNoDelivery(\result)
  //@ ensures (inv(invite) && canRecordExpectedInviteReceipt(invite, exactPositiveReceipt)) ==> alwaysOnlyAClaimedInviteCanHaveAReceipt(\result)
  //@ ensures (inv(invite) && canRecordExpectedInviteReceipt(invite, exactPositiveReceipt)) ==> stepExpectedInviteDeliveriesNeverGoBack(invite, \result)
  //@ ensures (inv(invite) && canRecordExpectedInviteReceipt(invite, exactPositiveReceipt)) ==> stepExpectedInviteTerminalStatesStayClosed(invite, \result)
  return canRecordExpectedInviteReceipt(invite, exactPositiveReceipt) ? ({ ...invite, phase: "Delivered" } as ExpectedInvite) : invite;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function canRequeueExpectedInvite(invite: ExpectedInvite, neverAdmitted: boolean, sameKey: boolean): boolean {
  return invite.phase === "Attempted" && neverAdmitted && sameKey;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function requeueExpectedInvite(invite: ExpectedInvite, neverAdmitted: boolean, sameKey: boolean): ExpectedInvite {
  //@ ensures (inv(invite) && canRequeueExpectedInvite(invite, neverAdmitted, sameKey)) ==> alwaysExpectedInviteDeliveriesAtMostOne(\result)
  //@ ensures (inv(invite) && canRequeueExpectedInvite(invite, neverAdmitted, sameKey)) ==> alwaysUnclaimedExpectedInviteHasNoDelivery(\result)
  //@ ensures (inv(invite) && canRequeueExpectedInvite(invite, neverAdmitted, sameKey)) ==> alwaysOnlyAClaimedInviteCanHaveAReceipt(\result)
  //@ ensures (inv(invite) && canRequeueExpectedInvite(invite, neverAdmitted, sameKey)) ==> stepExpectedInviteDeliveriesNeverGoBack(invite, \result)
  //@ ensures (inv(invite) && canRequeueExpectedInvite(invite, neverAdmitted, sameKey)) ==> stepExpectedInviteTerminalStatesStayClosed(invite, \result)
  return canRequeueExpectedInvite(invite, neverAdmitted, sameKey) ? ({ ...invite, phase: "Retryable" } as ExpectedInvite) : invite;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function alwaysExpectedInviteDeliveriesAtMostOne(invite: ExpectedInvite): boolean {
  return invite.deliveries >= 0 && invite.deliveries <= 1;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function alwaysUnclaimedExpectedInviteHasNoDelivery(invite: ExpectedInvite): boolean {
  return !(invite.phase === "Unissued" || invite.phase === "Queued") || invite.deliveries === 0;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function alwaysOnlyAClaimedInviteCanHaveAReceipt(invite: ExpectedInvite): boolean {
  return !(invite.phase === "Attempted" || invite.phase === "Retryable" || invite.phase === "Delivered" || invite.phase === "Redeemed") || invite.deliveries === 1;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function stepExpectedInviteDeliveriesNeverGoBack(before: ExpectedInvite, after: ExpectedInvite): boolean {
  return after.deliveries >= before.deliveries;
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawUnknownExpectedInviteCannotRetry(phase: ExpectedInvitePhase, sameKey: boolean): boolean {
  //@ ensures \result === true
  return !canRequeueExpectedInvite(({ phase: phase, expiresAt: 100, deliveries: 1 } as ExpectedInvite), false, sameKey);
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawSuppressedExpectedInviteCannotDispatch(dispatch: ExpectedInviteDispatchFacts): boolean {
  //@ ensures \result === true
  return !(!dispatch.recipientAllowed) || !expectedInviteMayDispatch(dispatch);
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function sometimesExpectedInviteCanSend(invite: ExpectedInvite): boolean {
  return invite.phase === "Attempted";
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function sometimesExpectedInviteCanRetry(invite: ExpectedInvite): boolean {
  return invite.phase === "Retryable";
}

/** Story: Send an invitation that the recipient expects / One durably claimed dispatch may contact the recipient (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function sometimesExpectedInviteFindsReceipt(invite: ExpectedInvite): boolean {
  return invite.phase === "Delivered";
}

/** Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteMayAccept(acceptance: ExpectedInviteAcceptanceFacts): boolean {
  return acceptance.exactApp && acceptance.verifiedRecipient && acceptance.unredeemed && acceptance.issuerCurrent && acceptance.recipientAllowed && expectedInviteLive(acceptance.now, acceptance.expiresAt);
}

/** Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function canAcceptExpectedInvite(invite: ExpectedInvite, now: number, exactApp: boolean, verifiedRecipient: boolean, issuerCurrent: boolean, recipientAllowed: boolean): boolean {
  return expectedInviteMayAccept(({ exactApp: exactApp, verifiedRecipient: verifiedRecipient, unredeemed: invite.phase === "Attempted" || invite.phase === "Delivered", issuerCurrent: issuerCurrent, recipientAllowed: recipientAllowed, now: now, expiresAt: invite.expiresAt } as ExpectedInviteAcceptanceFacts));
}

/** Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function acceptExpectedInvite(invite: ExpectedInvite, now: number, exactApp: boolean, verifiedRecipient: boolean, issuerCurrent: boolean, recipientAllowed: boolean): ExpectedInvite {
  //@ ensures (inv(invite) && canAcceptExpectedInvite(invite, now, exactApp, verifiedRecipient, issuerCurrent, recipientAllowed)) ==> alwaysExpectedInviteDeliveriesAtMostOne(\result)
  //@ ensures (inv(invite) && canAcceptExpectedInvite(invite, now, exactApp, verifiedRecipient, issuerCurrent, recipientAllowed)) ==> alwaysUnclaimedExpectedInviteHasNoDelivery(\result)
  //@ ensures (inv(invite) && canAcceptExpectedInvite(invite, now, exactApp, verifiedRecipient, issuerCurrent, recipientAllowed)) ==> alwaysOnlyAClaimedInviteCanHaveAReceipt(\result)
  //@ ensures (inv(invite) && canAcceptExpectedInvite(invite, now, exactApp, verifiedRecipient, issuerCurrent, recipientAllowed)) ==> stepExpectedInviteDeliveriesNeverGoBack(invite, \result)
  //@ ensures (inv(invite) && canAcceptExpectedInvite(invite, now, exactApp, verifiedRecipient, issuerCurrent, recipientAllowed)) ==> stepExpectedInviteTerminalStatesStayClosed(invite, \result)
  return canAcceptExpectedInvite(invite, now, exactApp, verifiedRecipient, issuerCurrent, recipientAllowed) ? ({ ...invite, phase: "Redeemed" } as ExpectedInvite) : invite;
}

/** Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function lawExpectedInviteAcceptanceRequiresVerifiedRecipient(acceptance: ExpectedInviteAcceptanceFacts): boolean {
  //@ ensures \result === true
  return !expectedInviteMayAccept(acceptance) || (acceptance.exactApp && acceptance.verifiedRecipient);
}

/** Story: Send an invitation that the recipient expects / Only the intended verified recipient can accept (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function sometimesExpectedInviteRedeemed(invite: ExpectedInvite): boolean {
  return invite.phase === "Redeemed";
}

/** Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteMayDecline(exactRecipient: boolean, contactStarted: boolean): boolean {
  return exactRecipient && contactStarted;
}

/** Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function expectedInviteContactStarted(phase: ExpectedInvitePhase): boolean {
  return phase === "Attempted" || phase === "Delivered";
}

/** Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function canCloseExpectedInvite(invite: ExpectedInvite, now: number, invalidated: boolean, exactRecipientDeclined: boolean): boolean {
  return (invite.phase === "Queued" || invite.phase === "Retryable" || expectedInviteContactStarted(invite.phase)) && (invalidated || !expectedInviteLive(now, invite.expiresAt) || expectedInviteMayDecline(exactRecipientDeclined, expectedInviteContactStarted(invite.phase)));
}

/** Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function closeExpectedInvite(invite: ExpectedInvite, now: number, invalidated: boolean, exactRecipientDeclined: boolean): ExpectedInvite {
  //@ ensures (inv(invite) && canCloseExpectedInvite(invite, now, invalidated, exactRecipientDeclined)) ==> alwaysExpectedInviteDeliveriesAtMostOne(\result)
  //@ ensures (inv(invite) && canCloseExpectedInvite(invite, now, invalidated, exactRecipientDeclined)) ==> alwaysUnclaimedExpectedInviteHasNoDelivery(\result)
  //@ ensures (inv(invite) && canCloseExpectedInvite(invite, now, invalidated, exactRecipientDeclined)) ==> alwaysOnlyAClaimedInviteCanHaveAReceipt(\result)
  //@ ensures (inv(invite) && canCloseExpectedInvite(invite, now, invalidated, exactRecipientDeclined)) ==> stepExpectedInviteDeliveriesNeverGoBack(invite, \result)
  //@ ensures (inv(invite) && canCloseExpectedInvite(invite, now, invalidated, exactRecipientDeclined)) ==> stepExpectedInviteTerminalStatesStayClosed(invite, \result)
  return canCloseExpectedInvite(invite, now, invalidated, exactRecipientDeclined) ? ({ ...invite, phase: "Closed" } as ExpectedInvite) : invite;
}

/** Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function stepExpectedInviteTerminalStatesStayClosed(before: ExpectedInvite, after: ExpectedInvite): boolean {
  return !(before.phase === "Redeemed" || before.phase === "Closed") || equal_expectedMemberInvitation(after, before);
}

/** Story: Send an invitation that the recipient expects / Decline, suppression and expiry end the invitation (spec/expectedMemberInvitation.md) @throws {never} */
//@ pure
export function sometimesExpectedInviteClosed(invite: ExpectedInvite): boolean {
  return invite.phase === "Closed";
}

function adapter_field_expectedMemberInvitation(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ExpectedInvite, event: Event): boolean {
  if (event.type === "stageExpectedInvite") return canStageExpectedInvite(current, event.request);
  if (event.type === "dispatchExpectedInvite") return canDispatchExpectedInvite(current, event.now, event.issuerCurrent, event.recipientAllowed, event.exactPayload);
  if (event.type === "recordExpectedInviteReceipt") return canRecordExpectedInviteReceipt(current, event.exactPositiveReceipt);
  if (event.type === "requeueExpectedInvite") return canRequeueExpectedInvite(current, event.neverAdmitted, event.sameKey);
  if (event.type === "acceptExpectedInvite") return canAcceptExpectedInvite(current, event.now, event.exactApp, event.verifiedRecipient, event.issuerCurrent, event.recipientAllowed);
  if (event.type === "closeExpectedInvite") return canCloseExpectedInvite(current, event.now, event.invalidated, event.exactRecipientDeclined);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ExpectedInvite, event: Event): ExpectedInvite {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "stageExpectedInvite") return canStageExpectedInvite(current, event.request) ? stageExpectedInvite(current, event.request) : current;
  if (event.type === "dispatchExpectedInvite") return canDispatchExpectedInvite(current, event.now, event.issuerCurrent, event.recipientAllowed, event.exactPayload) ? dispatchExpectedInvite(current, event.now, event.issuerCurrent, event.recipientAllowed, event.exactPayload) : current;
  if (event.type === "recordExpectedInviteReceipt") return canRecordExpectedInviteReceipt(current, event.exactPositiveReceipt) ? recordExpectedInviteReceipt(current, event.exactPositiveReceipt) : current;
  if (event.type === "requeueExpectedInvite") return canRequeueExpectedInvite(current, event.neverAdmitted, event.sameKey) ? requeueExpectedInvite(current, event.neverAdmitted, event.sameKey) : current;
  if (event.type === "acceptExpectedInvite") return canAcceptExpectedInvite(current, event.now, event.exactApp, event.verifiedRecipient, event.issuerCurrent, event.recipientAllowed) ? acceptExpectedInvite(current, event.now, event.exactApp, event.verifiedRecipient, event.issuerCurrent, event.recipientAllowed) : current;
  if (event.type === "closeExpectedInvite") return canCloseExpectedInvite(current, event.now, event.invalidated, event.exactRecipientDeclined) ? closeExpectedInvite(current, event.now, event.invalidated, event.exactRecipientDeclined) : current;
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
    const parse_ExpectedInviteRequestFacts = (v: unknown): ExpectedInviteRequestFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "direct") ? o0["direct"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "confirmedExpected") ? o0["confirmedExpected"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "exactTarget") ? o0["exactTarget"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "distinctRecipient") ? o0["distinctRecipient"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "issuerCurrent") ? o0["issuerCurrent"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "reviewClear") ? o0["reviewClear"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "recipientAllowed") ? o0["recipientAllowed"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "firstContact") ? o0["firstContact"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "transportAvailable") ? o0["transportAvailable"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "challengeCurrent") ? o0["challengeCurrent"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "now") ? o0["now"] : undefined; const f0_v10 = typeof f0_r10 === "number" && Number.isSafeInteger(f0_r10) ? f0_r10 + 0 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "expiresAt") ? o0["expiresAt"] : undefined; const f0_v11 = typeof f0_r11 === "number" && Number.isSafeInteger(f0_r11) ? f0_r11 + 0 : undefined; if (f0_v11 === undefined) return undefined; return { direct: f0_v0, confirmedExpected: f0_v1, exactTarget: f0_v2, distinctRecipient: f0_v3, issuerCurrent: f0_v4, reviewClear: f0_v5, recipientAllowed: f0_v6, firstContact: f0_v7, transportAvailable: f0_v8, challengeCurrent: f0_v9, now: f0_v10, expiresAt: f0_v11 }; };
    if (type === "stageExpectedInvite") { const r0 = Object.hasOwn(raw, "request") ? raw["request"] : undefined; const p0 = parse_ExpectedInviteRequestFacts(r0); if (p0 === undefined) return undefined; return { type: "stageExpectedInvite", request: p0 }; }
    if (type === "dispatchExpectedInvite") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "issuerCurrent") ? raw["issuerCurrent"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "recipientAllowed") ? raw["recipientAllowed"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "exactPayload") ? raw["exactPayload"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "dispatchExpectedInvite", now: p0, issuerCurrent: p1, recipientAllowed: p2, exactPayload: p3 }; }
    if (type === "recordExpectedInviteReceipt") { const r0 = Object.hasOwn(raw, "exactPositiveReceipt") ? raw["exactPositiveReceipt"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordExpectedInviteReceipt", exactPositiveReceipt: p0 }; }
    if (type === "requeueExpectedInvite") { const r0 = Object.hasOwn(raw, "neverAdmitted") ? raw["neverAdmitted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "sameKey") ? raw["sameKey"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "requeueExpectedInvite", neverAdmitted: p0, sameKey: p1 }; }
    if (type === "acceptExpectedInvite") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "exactApp") ? raw["exactApp"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "verifiedRecipient") ? raw["verifiedRecipient"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "issuerCurrent") ? raw["issuerCurrent"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "recipientAllowed") ? raw["recipientAllowed"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "acceptExpectedInvite", now: p0, exactApp: p1, verifiedRecipient: p2, issuerCurrent: p3, recipientAllowed: p4 }; }
    if (type === "closeExpectedInvite") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "invalidated") ? raw["invalidated"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "exactRecipientDeclined") ? raw["exactRecipientDeclined"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "closeExpectedInvite", now: p0, invalidated: p1, exactRecipientDeclined: p2 }; }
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
export function parseState(x: unknown): ExpectedInvite | undefined {
  try {
    const parse_ExpectedInvite = (v: unknown): ExpectedInvite | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_expectedMemberInvitation(o0, "phase"); const f0_v0 = (f0_r0 === "Unissued" || f0_r0 === "Queued" || f0_r0 === "Attempted" || f0_r0 === "Retryable" || f0_r0 === "Delivered" || f0_r0 === "Redeemed" || f0_r0 === "Closed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_expectedMemberInvitation(o0, "expiresAt"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_expectedMemberInvitation(o0, "deliveries"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, expiresAt: f0_v1, deliveries: f0_v2 }; };
    const parsed: ExpectedInvite | undefined = parse_ExpectedInvite(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ExpectedInvite {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_expectedMemberInvitation(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_expectedMemberInvitation(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_expectedMemberInvitation(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_expectedMemberInvitation((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
