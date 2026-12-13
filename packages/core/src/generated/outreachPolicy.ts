// GENERATED from spec/outreachPolicy.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { inboundMayCommand as postingPolicy_inboundMayCommand, lawAssistantProfileNeverCommands as postingPolicy_lawAssistantProfileNeverCommands, missingPostingFields as postingPolicy_missingPostingFields, postingNeedsArea as postingPolicy_postingNeedsArea, lawOnsiteDraftWithoutAreaNeedsAnswer as postingPolicy_lawOnsiteDraftWithoutAreaNeedsAnswer, postingNeedsLevel as postingPolicy_postingNeedsLevel, lawPublishedPostingHasLevel as postingPolicy_lawPublishedPostingHasLevel, lawCloseDoesNotNeedLevel as postingPolicy_lawCloseDoesNotNeedLevel, maxOpenings as postingPolicy_maxOpenings, openingsInRange as postingPolicy_openingsInRange, openingCountNeedsCorrection as postingPolicy_openingCountNeedsCorrection, lawOmittedCountUsesDefault as postingPolicy_lawOmittedCountUsesDefault, lawInvalidStatedCountNeedsCorrection as postingPolicy_lawInvalidStatedCountNeedsCorrection, payRangeAllowed as postingPolicy_payRangeAllowed, lawPayRangeIsOrdered as postingPolicy_lawPayRangeIsOrdered, confirmPosting as postingPolicy_confirmPosting, lawEditedPostingNeedsReadback as postingPolicy_lawEditedPostingNeedsReadback, lawStalePostingCannotBeConfirmed as postingPolicy_lawStalePostingCannotBeConfirmed, postingDraftCurrent as postingPolicy_postingDraftCurrent, lawClosedPostingIsNeverCurrent as postingPolicy_lawClosedPostingIsNeverCurrent, lawChangedPostingIsNeverCurrent as postingPolicy_lawChangedPostingIsNeverCurrent, lawNewDraftNeverOverwrites as postingPolicy_lawNewDraftNeverOverwrites, postingJobTypes as postingPolicy_postingJobTypes, postingTimezones as postingPolicy_postingTimezones, postingJobTypeAllowed as postingPolicy_postingJobTypeAllowed, postingTimezoneAllowed as postingPolicy_postingTimezoneAllowed, lawOmittedJobTypeAllowed as postingPolicy_lawOmittedJobTypeAllowed, lawOmittedTimezoneAllowed as postingPolicy_lawOmittedTimezoneAllowed, officialRoleLimit as postingPolicy_officialRoleLimit, officialRoleAllowed as postingPolicy_officialRoleAllowed, lawNoFourthOfficialRole as postingPolicy_lawNoFourthOfficialRole, lawEveryAvailableOfficialPlace as postingPolicy_lawEveryAvailableOfficialPlace } from "./postingPolicy.ts";


/** Story: Limit unsolicited messages across apps / The default daily proactive limit is three across all apps (spec/outreachPolicy.md) */
export const personDailyCap: number = 3;
/** Story: Limit unsolicited messages across apps / An initial invitation fits the member's participation state budget (spec/outreachPolicy.md) */
export const inviteBudgetDayMs: number = 86400000;
/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) */
export const unansweredInviteWaitMs: number = exact_outreachPolicy(72 * 3600000);
/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) */
export const unansweredInviteLimit: number = 2;
/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) */
export const reengagementSilenceMs: number = exact_outreachPolicy(30 * 86400000);
/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) */
export const reengagementHighValueMs: number = exact_outreachPolicy(7 * 86400000);
/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) */
export const reengagementDeliveryPrefix: string = "reengagement:";
/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) */
export const inviteJoinNoticeLifetimeMs: number = 2592000000;

/** Story: Limit unsolicited messages across apps / An initial invitation fits the member's participation state budget (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function initialInviteInBudgetWindow(sentAt: number, now: number, budgetWindowDays: number): boolean {
  return exact_outreachPolicy(now - sentAt) < exact_outreachPolicy(budgetWindowDays * inviteBudgetDayMs);
}

/** Story: Limit unsolicited messages across apps / An initial invitation fits the member's participation state budget (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function initialInviteBudgetSpent(sentInBudgetWindow: number, budgetLimit: number): boolean {
  return sentInBudgetWindow >= budgetLimit;
}

/** Story: Limit unsolicited messages across apps / An initial invitation fits the member's participation state budget (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawZeroBudgetIsAlwaysSpent(sentInBudgetWindow: number): boolean {
  //@ ensures \result === true
  return !(sentInBudgetWindow >= 0) || initialInviteBudgetSpent(sentInBudgetWindow, 0);
}

/** Story: Limit unsolicited messages across apps / An initial invitation fits the member's participation state budget (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawBudgetBelowLimitIsOpen(sentInBudgetWindow: number, budgetLimit: number): boolean {
  //@ ensures \result === true
  return !(sentInBudgetWindow < budgetLimit) || !initialInviteBudgetSpent(sentInBudgetWindow, budgetLimit);
}

/** Story: Limit unsolicited messages across apps / An initial invitation fits the member's participation state budget (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInvitationAtWindowEdgeLeavesTheWindow(sentAt: number, budgetWindowDays: number): boolean {
  //@ ensures \result === true
  return !initialInviteInBudgetWindow(sentAt, exact_outreachPolicy(sentAt + exact_outreachPolicy(budgetWindowDays * inviteBudgetDayMs)), budgetWindowDays);
}

/** Story: Limit unsolicited messages across apps / An initial invitation fits the member's participation state budget (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInvitationJustSentCounts(sentAt: number, budgetWindowDays: number): boolean {
  //@ ensures \result === true
  return !(budgetWindowDays > 0) || initialInviteInBudgetWindow(sentAt, sentAt, budgetWindowDays);
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function unansweredInviteCounts(accepted: boolean, acceptedAt: number, expired: boolean, expiredAt: number, now: number): boolean {
  return accepted && acceptedAt <= now && ((expired && acceptedAt <= expiredAt && expiredAt <= now) || exact_outreachPolicy(now - acceptedAt) >= unansweredInviteWaitMs);
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function unansweredInvitePause(count: number): boolean {
  return count >= unansweredInviteLimit;
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawUnacceptedInvitationDoesNotCount(acceptedAt: number, expired: boolean, expiredAt: number, now: number): boolean {
  //@ ensures \result === true
  return !unansweredInviteCounts(false, acceptedAt, expired, expiredAt, now);
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInvitationCountsAtTerminalExpiry(acceptedAt: number, expiredAt: number): boolean {
  //@ ensures \result === true
  return !(acceptedAt <= expiredAt) || unansweredInviteCounts(true, acceptedAt, true, expiredAt, expiredAt);
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInvitationCountsAtWait(acceptedAt: number): boolean {
  //@ ensures \result === true
  return unansweredInviteCounts(true, acceptedAt, false, 0, exact_outreachPolicy(acceptedAt + unansweredInviteWaitMs));
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawTooFewInvitationsDoNotPause(count: number): boolean {
  //@ ensures \result === true
  return !(count < unansweredInviteLimit) || !unansweredInvitePause(count);
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function unansweredInviteCountAfterInbound(count: number, inbound: boolean): number {
  return inbound ? 0 : count;
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInboundMessageEndsThePause(count: number): boolean {
  //@ ensures \result === true
  return !unansweredInvitePause(unansweredInviteCountAfterInbound(count, postingPolicy_inboundMayCommand("thread")));
}

/** Story: Pause new offers after two unanswered invitations / Count a sent invitation at terminal expiry or after 72 hours (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawAssistantProfileKeepsUnanswered(count: number): boolean {
  //@ ensures \result === true
  return unansweredInviteCountAfterInbound(count, postingPolicy_inboundMayCommand("mcp")) === count;
}

/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function reengagementCutoffIndex(count: number): number {
  return count <= 0 ? -1 : quotient_outreachPolicy(exact_outreachPolicy(count - 1), 4);
}

/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawReengagementTopQuarter(count: number): boolean {
  //@ ensures \result === true
  const local_0 = reengagementCutoffIndex(count);
  return count <= 0 ? local_0 === -1 : local_0 >= 0 && exact_outreachPolicy(local_0 * 4) < count && exact_outreachPolicy(exact_outreachPolicy(local_0 + 1) * 4) >= count;
}

/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function reengagementEvidenceCurrent(onlyWhenAsked: boolean, heldHighAt: number, now: number): boolean {
  return onlyWhenAsked && heldHighAt > 0 && heldHighAt <= now && exact_outreachPolicy(now - heldHighAt) <= reengagementHighValueMs;
}

/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function reengagementMayStage(onlyWhenAsked: boolean, lastInbound: number, lastAsk: number, heldHighAt: number, now: number): boolean {
  return reengagementEvidenceCurrent(onlyWhenAsked, heldHighAt, now) && exact_outreachPolicy(now - lastInbound) >= reengagementSilenceMs && exact_outreachPolicy(now - lastAsk) >= reengagementSilenceMs;
}

/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function reengagementMayDispatch(onlyWhenAsked: boolean, used: boolean, lastInbound: number, lastAsk: number, heldHighAt: number, stagedAt: number, now: number): boolean {
  return reengagementEvidenceCurrent(onlyWhenAsked, heldHighAt, now) && used && stagedAt <= now && lastAsk === stagedAt && exact_outreachPolicy(stagedAt - lastInbound) >= reengagementSilenceMs;
}

/** Story: Pause new offers after two unanswered invitations / Re-engagement requires current evidence of silence (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawReplyStopsPendingReengagement(onlyWhenAsked: boolean, used: boolean, lastInbound: number, lastAsk: number, heldHighAt: number, stagedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !(lastInbound >= stagedAt) || !reengagementMayDispatch(onlyWhenAsked, used, lastInbound, lastAsk, heldHighAt, stagedAt, now);
}

/** Story: Keep minors out of introductions and recruiting / Recruiting is an adult-only message at the time it is sent (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function outreachRequiresAdult(kind: string): boolean {
  return kind === "probe" || kind === "reveal" || kind === "nudge" || kind === "scheduling" || kind === "reminder" || kind === "feedback" || kind === "relay" || kind === "growth" || kind === "invite_notice" || kind === "home_help_consent" || kind === "worthwhile" || kind === "reengage";
}

/** Story: Keep minors out of introductions and recruiting / Recruiting is an adult-only message at the time it is sent (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function outreachTeenItemKind(kind: string): boolean {
  return kind === "probe" || kind === "reveal" || kind === "nudge" || kind === "scheduling" || kind === "reminder" || kind === "feedback" || kind === "relay";
}

/** Story: Keep minors out of introductions and recruiting / Recruiting is an adult-only message at the time it is sent (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawRecruitingRequiresAdult(kind: string): boolean {
  //@ ensures \result === true
  return !(kind === "growth") || outreachRequiresAdult(kind);
}

/** Story: Keep minors out of introductions and recruiting / Recruiting is an adult-only message at the time it is sent (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawRecruitingIsNeverATeenItemKind(kind: string): boolean {
  //@ ensures \result === true
  return !(kind === "growth" || kind === "invite_notice" || kind === "home_help_consent" || kind === "worthwhile" || kind === "reengage") || !outreachTeenItemKind(kind);
}

/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function inviteJoinNoticeCurrent(attributed: boolean, inviteeConsents: boolean, bothEligible: boolean, ageMs: number): boolean {
  return attributed && inviteeConsents && bothEligible && ageMs >= 0 && ageMs < inviteJoinNoticeLifetimeMs;
}

/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function inviteJoinNoticeConflictsWithRole(sameMember: boolean, sameFirstName: boolean): boolean {
  return sameMember || sameFirstName;
}

/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInviteJoinNoticeWaitsForNamesake(sameMember: boolean): boolean {
  //@ ensures \result === true
  return inviteJoinNoticeConflictsWithRole(sameMember, true);
}

/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function inviteJoinNoticeMayRideReply(directMemberTurn: boolean, reply: boolean, carriesMemberText: boolean, inviteeHasRole: boolean): boolean {
  return directMemberTurn && reply && !carriesMemberText && !inviteeHasRole;
}

/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInviteJoinNoticeNeedsAttribution(inviteeConsents: boolean, bothEligible: boolean, ageMs: number): boolean {
  //@ ensures \result === true
  return !inviteJoinNoticeCurrent(false, inviteeConsents, bothEligible, ageMs);
}

/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInviteJoinNoticeRequiresMemberTurn(reply: boolean, carriesMemberText: boolean, inviteeHasRole: boolean): boolean {
  //@ ensures \result === true
  return !inviteJoinNoticeMayRideReply(false, reply, carriesMemberText, inviteeHasRole);
}

/** Story: Hear when someone I invited joins / An eligible join receipt can ride on a current reply (spec/outreachPolicy.md) @throws {never} */
//@ pure
export function lawInviteJoinNoticeNeverNamesARole(directMemberTurn: boolean, reply: boolean, carriesMemberText: boolean): boolean {
  //@ ensures \result === true
  return !inviteJoinNoticeMayRideReply(directMemberTurn, reply, carriesMemberText, true);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_outreachPolicy(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_outreachPolicy(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError(`${a} cannot be divided by zero`);
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
