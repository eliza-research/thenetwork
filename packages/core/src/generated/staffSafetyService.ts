// GENERATED from spec/staffSafetyService.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { participationControlAllowed as participationControls_participationControlAllowed, controlQuietHoursValid as participationControls_controlQuietHoursValid, quietHoursCommandComplete as participationControls_quietHoursCommandComplete, quietHoursOffHour as participationControls_quietHoursOffHour, quietHoursEmpty as participationControls_quietHoursEmpty, lawMissingEndpointNeedsClarification as participationControls_lawMissingEndpointNeedsClarification, lawQuietHoursOffIsEmpty as participationControls_lawQuietHoursOffIsEmpty, participationCategoryAllowed as participationControls_participationCategoryAllowed, changeParticipationCategory as participationControls_changeParticipationCategory, controlRomanceOptIn as participationControls_controlRomanceOptIn, lawNonLoveCategoryLeavesLovePermission as participationControls_lawNonLoveCategoryLeavesLovePermission, participationControlState as participationControls_participationControlState, pauseUntilWeekdayDaysAhead as participationControls_pauseUntilWeekdayDaysAhead, lawPauseUntilWeekdayEndsAhead as participationControls_lawPauseUntilWeekdayEndsAhead } from "./participationControls.ts";

/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) */
export type ServiceSafetyPhase = "ServiceSafetyStarting" | "HoldRemainingTargets" | "HoldDidNotApply" | "BanNeedsCrossApp" | "BanNoPerson" | "ReadingBanPhones" | "BanNoPhone" | "ReadingExistingBan" | "BanAlreadyExists" | "ApplyingPhoneBan" | "ApplyingPersonBan" | "ResumingBanProjection" | "PerformingAuditedAction" | "RecordingAuditResult";
/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) */
export interface ServiceSafetyFlow { phase: ServiceSafetyPhase; phoneOnly: boolean }
/** Story: Resolve a minor signal without dismissing a valid concern / Age clearance dismisses only the selected member's open minor reports (spec/staffSafetyService.md) */
export type StaffClearSummary = "ClearRefused" | "ClearSucceeded" | "ClearNoSignal";
/** Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it (spec/staffSafetyService.md) */
export type AgentSignalRoute = "SignalOpensSafetyCase" | "SignalPausesApp" | "SignalKeptAsContext";
/** Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation (spec/staffSafetyService.md) */
export type AgentPauseConfirmation = "PauseConfirmedByReplyText" | "PauseConfirmedInInbox" | "PauseNotConfirmed";
/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) */
export type AgentSignalPhase = "SignalWaiting" | "SignalReviewed" | "SignalDismissed";

/** One variant per transition in the spec. */
export type Event =
  | { type: "readPrimaryHold"; applied: boolean }
  | { type: "recordRequestedSafetyAudit" }
  | { type: "recordCompletedSafetyAction" }
  | { type: "startStaffBan"; everywhere: boolean; hasPerson: boolean; phoneOnly: boolean }
  | { type: "readStaffBanPhones"; hasPhone: boolean }
  | { type: "checkExistingStaffBan"; alreadyBanned: boolean; pendingProjection: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/staffSafetyService.md","transitions":{"readPrimaryHold":"Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first","recordRequestedSafetyAudit":"Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order","recordCompletedSafetyAction":"Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order","startStaffBan":"Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person","readStaffBanPhones":"Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person","checkExistingStaffBan":"Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person"},"guards":{"readPrimaryHold":"Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first","recordRequestedSafetyAudit":"Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order","recordCompletedSafetyAction":"Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order","startStaffBan":"Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person","readStaffBanPhones":"Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person","checkExistingStaffBan":"Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person"},"schemas":{"ServiceSafetyPhase":"Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first","ServiceSafetyFlow":"Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first","StaffClearSummary":"Story: Resolve a minor signal without dismissing a valid concern / Age clearance dismisses only the selected member's open minor reports","AgentSignalRoute":"Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it","AgentPauseConfirmation":"Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation","AgentSignalPhase":"Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once"}};

/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) */
export const initial: ServiceSafetyFlow = { phase: "ServiceSafetyStarting", phoneOnly: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ServiceSafetyFlow): boolean {
  return true;
}

/** Story: Hold a member without exposing their other memberships / Staff act within their resolved scope (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffSafetyMembershipLive(membership: string): boolean {
  return membership !== "removed" && membership !== "invited";
}

/** Story: Hold a member without exposing their other memberships / Staff act within their resolved scope (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffSafetySelectsTarget(everywhere: boolean, requestedRuntime: boolean): boolean {
  return everywhere || requestedRuntime;
}

/** Story: Hold a member without exposing their other memberships / Staff act within their resolved scope (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffSafetyAuditScope(targets: number): string {
  return targets > 1 ? "every_app" : "this_app";
}

/** Story: Hold a member without exposing their other memberships / Staff act within their resolved scope (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffSafetyActionReach(allAppsAuthority: boolean, linkedPerson: boolean): string {
  return allAppsAuthority && linkedPerson ? "all" : "app";
}

/** Story: Hold a member without exposing their other memberships / Staff act within their resolved scope (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawAppStaffReachOneApp(linkedPerson: boolean): boolean {
  //@ ensures \result === true
  return staffSafetyActionReach(false, linkedPerson) === "app";
}

/** Story: Hold a member without exposing their other memberships / Staff act within their resolved scope (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawLocalStaffTargetStaysInScope(requestedRuntime: boolean): boolean {
  //@ ensures \result === true
  return !staffSafetySelectsTarget(false, requestedRuntime) || requestedRuntime;
}

/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function canReadPrimaryHold(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "ServiceSafetyStarting";
}

/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function readPrimaryHold(flow: ServiceSafetyFlow, applied: boolean): ServiceSafetyFlow {
  //@ ensures (inv(flow) && canReadPrimaryHold(flow)) ==> stepSafetyResultFollowsAction(flow, "readPrimaryHold", \result)
  return { ...flow, phase: applied ? "HoldRemainingTargets" : "HoldDidNotApply" };
}

/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffSafetyReportFor(ownsReport: boolean, reportId: string): string {
  return ownsReport ? reportId : "";
}

/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawOtherTargetsGetNoReport(reportId: string): boolean {
  //@ ensures \result === true
  return staffSafetyReportFor(false, reportId) === "";
}

/** Story: Hold a member without exposing their other memberships / Apply a hold to the requested member first (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function sometimesCanHoldRelatedTargets(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "HoldRemainingTargets";
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function durableStaffHoldScope(allAppsAuthority: boolean, currentApp: string): string {
  return allAppsAuthority ? "*" : currentApp;
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function durableStaffHoldCoversApp(localHold: boolean, globalHold: boolean, appReleased: boolean): boolean {
  return localHold || (globalHold && !appReleased);
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function durableStaffHoldLiftAllowed(globallyCovered: boolean, allAppsAuthority: boolean): boolean {
  return !globallyCovered || allAppsAuthority;
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function durableStaffHoldSnapshotStatus(accountStatus: string, staffHeld: boolean): string {
  return staffHeld ? "restricted" : accountStatus;
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function erasureKeepsStaffHold(releasedToNewHolder: boolean): boolean {
  return !releasedToNewHolder;
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawErasedThenRejoinedNumberStaysHeld(accountStatus: string): boolean {
  //@ ensures \result === true
  return durableStaffHoldSnapshotStatus(accountStatus, erasureKeepsStaffHold(false)) === "restricted";
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawLocalStaffCannotReleaseGlobalHold(globallyCovered: boolean): boolean {
  //@ ensures \result === true
  return !globallyCovered || !durableStaffHoldLiftAllowed(globallyCovered, false);
}

/** Story: Hold a member without exposing their other memberships / A staff hold survives ordinary app membership changes (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawReleaseOfOneAppLeavesOtherAppsHeld(globalHold: boolean): boolean {
  //@ ensures \result === true
  return !globalHold || (!durableStaffHoldCoversApp(false, globalHold, true) && durableStaffHoldCoversApp(false, globalHold, false));
}

/** Story: Hold a member without exposing their other memberships / A committed trust hold follows the person through ordinary app leave (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function carryTrustHoldOnAppLeave(ordinaryAppLeave: boolean, trustLevel: string): boolean {
  return ordinaryAppLeave && trustLevel === "hold";
}

/** Story: Hold a member without exposing their other memberships / A committed trust hold follows the person through ordinary app leave (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function carriedTrustHoldRecordAllowed(currentOwner: boolean, canonicalBan: boolean, staffHoldCoversApp: boolean): boolean {
  return currentOwner && !(canonicalBan || staffHoldCoversApp);
}

/** Story: Hold a member without exposing their other memberships / A committed trust hold follows the person through ordinary app leave (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawWatchDoesNotCarryAcrossLeave(ordinaryAppLeave: boolean): boolean {
  //@ ensures \result === true
  return !carryTrustHoldOnAppLeave(ordinaryAppLeave, "watch");
}

/** Story: Hold a member without exposing their other memberships / A committed trust hold follows the person through ordinary app leave (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawCarriedTrustHoldRequiresOneCurrentOwner(canonicalBan: boolean, staffHoldCoversApp: boolean): boolean {
  //@ ensures \result === true
  return !carriedTrustHoldRecordAllowed(false, canonicalBan, staffHoldCoversApp);
}

/** Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function canRecordRequestedSafetyAudit(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "ServiceSafetyStarting";
}

/** Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function recordRequestedSafetyAudit(flow: ServiceSafetyFlow): ServiceSafetyFlow {
  //@ ensures (inv(flow) && canRecordRequestedSafetyAudit(flow)) ==> stepSafetyResultFollowsAction(flow, "recordRequestedSafetyAudit", \result)
  return { ...flow, phase: "PerformingAuditedAction" };
}

/** Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function canRecordCompletedSafetyAction(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "PerformingAuditedAction";
}

/** Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function recordCompletedSafetyAction(flow: ServiceSafetyFlow): ServiceSafetyFlow {
  //@ ensures (inv(flow) && canRecordCompletedSafetyAction(flow)) ==> stepSafetyResultFollowsAction(flow, "recordCompletedSafetyAction", \result)
  return { ...flow, phase: "RecordingAuditResult" };
}

/** Story: Hold a member without exposing their other memberships / Keep the requested and result audits in order (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function stepSafetyResultFollowsAction(before: ServiceSafetyFlow, via: string, after: ServiceSafetyFlow): boolean {
  return !(after.phase === "RecordingAuditResult") || (before.phase === "PerformingAuditedAction" && via === "recordCompletedSafetyAction");
}

/** Story: Resolve a minor signal without dismissing a valid concern / Age clearance dismisses only the selected member's open minor reports (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffAgeMayReviewReports(cleared: boolean, noSignal: boolean): boolean {
  return cleared || noSignal;
}

/** Story: Resolve a minor signal without dismissing a valid concern / Age clearance dismisses only the selected member's open minor reports (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffMinorReportDismissible(sameMember: boolean, minorReport: boolean, open: boolean): boolean {
  return sameMember && minorReport && open;
}

/** Story: Resolve a minor signal without dismissing a valid concern / Age clearance dismisses only the selected member's open minor reports (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffAgeAppCleared(cleared: boolean, dismissed: boolean): boolean {
  return cleared || dismissed;
}

/** Story: Resolve a minor signal without dismissing a valid concern / Age clearance dismisses only the selected member's open minor reports (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffAgeClearSummary(refused: boolean, anyCleared: boolean): StaffClearSummary {
  return refused ? "ClearRefused" : (anyCleared ? "ClearSucceeded" : "ClearNoSignal");
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function canStartStaffBan(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "ServiceSafetyStarting";
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function startStaffBan(flow: ServiceSafetyFlow, everywhere: boolean, hasPerson: boolean, phoneOnly: boolean): ServiceSafetyFlow {
  //@ ensures (inv(flow) && canStartStaffBan(flow)) ==> stepSafetyResultFollowsAction(flow, "startStaffBan", \result)
  return { phoneOnly: phoneOnly, phase: !everywhere ? "BanNeedsCrossApp" : (!hasPerson ? "BanNoPerson" : "ReadingBanPhones") };
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function canReadStaffBanPhones(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "ReadingBanPhones";
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function readStaffBanPhones(flow: ServiceSafetyFlow, hasPhone: boolean): ServiceSafetyFlow {
  //@ ensures (inv(flow) && canReadStaffBanPhones(flow)) ==> stepSafetyResultFollowsAction(flow, "readStaffBanPhones", \result)
  return { ...flow, phase: flow.phoneOnly && !hasPhone ? "BanNoPhone" : "ReadingExistingBan" };
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function canCheckExistingStaffBan(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "ReadingExistingBan";
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function checkExistingStaffBan(flow: ServiceSafetyFlow, alreadyBanned: boolean, pendingProjection: boolean): ServiceSafetyFlow {
  //@ ensures (inv(flow) && canCheckExistingStaffBan(flow)) ==> stepSafetyResultFollowsAction(flow, "checkExistingStaffBan", \result)
  return { ...flow, phase: alreadyBanned && pendingProjection ? "ResumingBanProjection" : (alreadyBanned ? "BanAlreadyExists" : (flow.phoneOnly ? "ApplyingPhoneBan" : "ApplyingPersonBan")) };
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function sometimesAppliesPhoneBan(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "ApplyingPhoneBan";
}

/** Story: Apply a confirmed phone or person ban / Both ban scopes require authority on every app and a linked person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function sometimesAppliesPersonBan(flow: ServiceSafetyFlow): boolean {
  return flow.phase === "ApplyingPersonBan";
}

/** Story: Apply a confirmed phone or person ban / A ban covers the reported number and the number current at the decision (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function includeLockedBanPhone(observedHash: string, currentHash: string): boolean {
  return observedHash !== "" && currentHash !== "" && currentHash !== observedHash;
}

/** Story: Apply a confirmed phone or person ban / A ban covers the reported number and the number current at the decision (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawNoDuplicateLockedBanPhone(hash: string): boolean {
  //@ ensures \result === true
  return !includeLockedBanPhone(hash, hash);
}

/** Story: Apply a confirmed phone or person ban / An interrupted ban resumes from its saved authority (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawIncompleteRecordedBanCanResume(flow: ServiceSafetyFlow): boolean {
  //@ ensures \result === true
  return checkExistingStaffBan(flow, true, true).phase === "ResumingBanProjection";
}

/** Story: Apply a confirmed phone or person ban / An interrupted ban resumes from its saved authority (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawCompletedBanCannotResume(flow: ServiceSafetyFlow): boolean {
  //@ ensures \result === true
  return checkExistingStaffBan(flow, true, false).phase === "BanAlreadyExists";
}

/** Story: Apply a confirmed phone or person ban / Live enrollment and ban projection use the current person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffBanEnrollmentAllowed(liveOwner: boolean, verifiedBinding: boolean, banned: boolean): boolean {
  return liveOwner && verifiedBinding && !banned;
}

/** Story: Apply a confirmed phone or person ban / Live enrollment and ban projection use the current person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function staffBanSnapshotStatus(accountStatus: string, banned: boolean): string {
  return banned ? "restricted" : accountStatus;
}

/** Story: Apply a confirmed phone or person ban / Live enrollment and ban projection use the current person (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawBannedEnrollmentCannotCommit(liveOwner: boolean, verifiedBinding: boolean): boolean {
  //@ ensures \result === true
  return !staffBanEnrollmentAllowed(liveOwner, verifiedBinding, true);
}

/** Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function agentSignalRoute(kind: string): AgentSignalRoute {
  return kind === "safety_concern" ? "SignalOpensSafetyCase" : (kind === "opt_out" ? "SignalPausesApp" : "SignalKeptAsContext");
}

/** Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function agentSignalWaitsForStaff(kind: string): boolean {
  return agentSignalRoute(kind) === "SignalOpensSafetyCase";
}

/** Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function agentOptOutParticipation(kind: string, saved: string): string {
  return agentSignalRoute(kind) === "SignalPausesApp" ? participationControls_participationControlState(true) : saved;
}

/** Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawAgentSafetyConcernReachesStaff(kind: string): boolean {
  //@ ensures \result === true
  return !(kind === "safety_concern") || agentSignalWaitsForStaff(kind);
}

/** Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawAgentOptOutPausesOnlyMatching(saved: string): boolean {
  //@ ensures \result === true
  return agentOptOutParticipation("opt_out", saved) === "paused" && !agentSignalWaitsForStaff("opt_out");
}

/** Story: Route an agent signal to an accountable decision / An agent signal goes to the decision that owns it (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawOtherSignalsLeaveParticipation(kind: string, saved: string): boolean {
  //@ ensures \result === true
  return !(kind !== "opt_out") || agentOptOutParticipation(kind, saved) === saved;
}

/** Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function agentPauseConfirmation(kind: string, pauseApplied: boolean, textsOff: boolean): AgentPauseConfirmation {
  return agentSignalRoute(kind) !== "SignalPausesApp" || !pauseApplied ? "PauseNotConfirmed" : (textsOff ? "PauseConfirmedInInbox" : "PauseConfirmedByReplyText");
}

/** Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawAppliedPauseGetsOneConfirmation(textsOff: boolean): boolean {
  //@ ensures \result === true
  return agentPauseConfirmation("opt_out", true, textsOff) !== "PauseNotConfirmed";
}

/** Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawUnchangedPauseGetsNoConfirmation(kind: string, textsOff: boolean): boolean {
  //@ ensures \result === true
  return agentPauseConfirmation(kind, false, textsOff) === "PauseNotConfirmed";
}

/** Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawOptedOutMemberIsNeverTexted(kind: string, pauseApplied: boolean): boolean {
  //@ ensures \result === true
  return agentPauseConfirmation(kind, pauseApplied, true) !== "PauseConfirmedByReplyText";
}

/** Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawTextsOnGetTheReplyText(pauseApplied: boolean): boolean {
  //@ ensures \result === true
  return !pauseApplied || agentPauseConfirmation("opt_out", pauseApplied, false) === "PauseConfirmedByReplyText";
}

/** Story: Route an agent signal to an accountable decision / An applied agent pause gives the member one confirmation (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawOnlyAPauseIsConfirmed(kind: string, pauseApplied: boolean, textsOff: boolean): boolean {
  //@ ensures \result === true
  return !(agentSignalRoute(kind) !== "SignalPausesApp") || agentPauseConfirmation(kind, pauseApplied, textsOff) === "PauseNotConfirmed";
}

/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function agentSignalDecisionAllowed(safetyRole: boolean, phase: AgentSignalPhase): boolean {
  return safetyRole && phase === "SignalWaiting";
}

/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function agentSignalAfterDecision(phase: AgentSignalPhase, safetyRole: boolean, dismiss: boolean): AgentSignalPhase {
  return agentSignalDecisionAllowed(safetyRole, phase) ? (dismiss ? "SignalDismissed" : "SignalReviewed") : phase;
}

/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawDecidedAgentSignalStaysDecided(phase: AgentSignalPhase, safetyRole: boolean, dismiss: boolean): boolean {
  //@ ensures \result === true
  return !(phase !== "SignalWaiting") || agentSignalAfterDecision(phase, safetyRole, dismiss) === phase;
}

/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawOnlySafetyStaffDecideAgentSignals(phase: AgentSignalPhase, dismiss: boolean): boolean {
  //@ ensures \result === true
  return agentSignalAfterDecision(phase, false, dismiss) === phase;
}

/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function agentSignalEvidenceShown(safetyRole: boolean, ageInDoubt: boolean): boolean {
  return safetyRole || !ageInDoubt;
}

/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawReviewerNeverReadsMinorEvidence(ageInDoubt: boolean): boolean {
  //@ ensures \result === true
  return !ageInDoubt || !agentSignalEvidenceShown(false, ageInDoubt);
}

/** Story: Route an agent signal to an accountable decision / Safety staff decide a waiting agent signal once (spec/staffSafetyService.md) @throws {never} */
//@ pure
export function lawAdultEvidenceShownToReviewers(safetyRole: boolean): boolean {
  //@ ensures \result === true
  return agentSignalEvidenceShown(safetyRole, false);
}

function adapter_field_staffSafetyService(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ServiceSafetyFlow, event: Event): boolean {
  if (event.type === "readPrimaryHold") return canReadPrimaryHold(current);
  if (event.type === "recordRequestedSafetyAudit") return canRecordRequestedSafetyAudit(current);
  if (event.type === "recordCompletedSafetyAction") return canRecordCompletedSafetyAction(current);
  if (event.type === "startStaffBan") return canStartStaffBan(current);
  if (event.type === "readStaffBanPhones") return canReadStaffBanPhones(current);
  if (event.type === "checkExistingStaffBan") return canCheckExistingStaffBan(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ServiceSafetyFlow, event: Event): ServiceSafetyFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "readPrimaryHold") return canReadPrimaryHold(current) ? readPrimaryHold(current, event.applied) : current;
  if (event.type === "recordRequestedSafetyAudit") return canRecordRequestedSafetyAudit(current) ? recordRequestedSafetyAudit(current) : current;
  if (event.type === "recordCompletedSafetyAction") return canRecordCompletedSafetyAction(current) ? recordCompletedSafetyAction(current) : current;
  if (event.type === "startStaffBan") return canStartStaffBan(current) ? startStaffBan(current, event.everywhere, event.hasPerson, event.phoneOnly) : current;
  if (event.type === "readStaffBanPhones") return canReadStaffBanPhones(current) ? readStaffBanPhones(current, event.hasPhone) : current;
  if (event.type === "checkExistingStaffBan") return canCheckExistingStaffBan(current) ? checkExistingStaffBan(current, event.alreadyBanned, event.pendingProjection) : current;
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
    if (type === "readPrimaryHold") { const r0 = Object.hasOwn(raw, "applied") ? raw["applied"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readPrimaryHold", applied: p0 }; }
    if (type === "recordRequestedSafetyAudit") return { type: "recordRequestedSafetyAudit" };
    if (type === "recordCompletedSafetyAction") return { type: "recordCompletedSafetyAction" };
    if (type === "startStaffBan") { const r0 = Object.hasOwn(raw, "everywhere") ? raw["everywhere"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "hasPerson") ? raw["hasPerson"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "phoneOnly") ? raw["phoneOnly"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "startStaffBan", everywhere: p0, hasPerson: p1, phoneOnly: p2 }; }
    if (type === "readStaffBanPhones") { const r0 = Object.hasOwn(raw, "hasPhone") ? raw["hasPhone"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readStaffBanPhones", hasPhone: p0 }; }
    if (type === "checkExistingStaffBan") { const r0 = Object.hasOwn(raw, "alreadyBanned") ? raw["alreadyBanned"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "pendingProjection") ? raw["pendingProjection"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkExistingStaffBan", alreadyBanned: p0, pendingProjection: p1 }; }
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
export function parseState(x: unknown): ServiceSafetyFlow | undefined {
  try {
    const parse_ServiceSafetyFlow = (v: unknown): ServiceSafetyFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_staffSafetyService(o0, "phase"); const f0_v0 = (f0_r0 === "ServiceSafetyStarting" || f0_r0 === "HoldRemainingTargets" || f0_r0 === "HoldDidNotApply" || f0_r0 === "BanNeedsCrossApp" || f0_r0 === "BanNoPerson" || f0_r0 === "ReadingBanPhones" || f0_r0 === "BanNoPhone" || f0_r0 === "ReadingExistingBan" || f0_r0 === "BanAlreadyExists" || f0_r0 === "ApplyingPhoneBan" || f0_r0 === "ApplyingPersonBan" || f0_r0 === "ResumingBanProjection" || f0_r0 === "PerformingAuditedAction" || f0_r0 === "RecordingAuditResult") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_staffSafetyService(o0, "phoneOnly"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, phoneOnly: f0_v1 }; };
    const parsed: ServiceSafetyFlow | undefined = parse_ServiceSafetyFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ServiceSafetyFlow {
  //@ ensures inv(\result)
  return initial;
}
