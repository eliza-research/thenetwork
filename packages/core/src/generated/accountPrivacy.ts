// GENERATED from spec/accountPrivacy.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) */
export type PrivacyOperation = "LeaveApp" | "DeleteAccount" | "ExportApp";
/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) */
export type PrivacyPhase = "AwaitingOperation" | "AwaitingLeaveConsent" | "AwaitingAppForget" | "AwaitingAccountOwner" | "AwaitingAccountCleanup" | "AwaitingAccountErasure" | "AwaitingAppExport" | "AwaitingConsentExport" | "CompletePrivacyRequest" | "RefusedPrivacyRequest";
/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) */
export interface PrivacyRequest { phase: PrivacyPhase; operation: PrivacyOperation; optedOut: boolean; ownerChecked: boolean; cleanupDone: boolean; includeMembership: boolean; membershipBound: boolean }
/** Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app (spec/accountPrivacy.md) */
export type PrivacySupportOperation = "SupportExport" | "SupportErase";
/** Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app (spec/accountPrivacy.md) */
export type PrivacySupportScope = "SupportOneApp" | "SupportEveryApp";
/** Story: Staff carry out an export or erasure request sent to support / Staff act only on the confirmed person after a fresh code from the number (spec/accountPrivacy.md) */
export type PrivacySupportDecision = "SupportProceeds" | "SupportAlreadyDone" | "SupportUnavailable" | "SupportTargetChanged" | "SupportCodeRefused";

/** One variant per transition in the spec. */
export type Event =
  | { type: "beginPrivacyRequest"; operation: PrivacyOperation }
  | { type: "recordLeaveConsent"; recorded: boolean; membershipBound: boolean }
  | { type: "recordAppForget" }
  | { type: "checkErasureOwner"; authorityCurrent: boolean }
  | { type: "recordAccountCleanup" }
  | { type: "recordAccountErasure"; committed: boolean }
  | { type: "checkAppExport"; membershipBound: boolean }
  | { type: "recordConsentExport" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/accountPrivacy.md","transitions":{"beginPrivacyRequest":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","recordLeaveConsent":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","recordAppForget":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","checkErasureOwner":"Story: Erase my account / Erasure follows the authorized person across a number change","recordAccountCleanup":"Story: Erase my account / Erasure follows the authorized person across a number change","recordAccountErasure":"Story: Erase my account / Erasure follows the authorized person across a number change","checkAppExport":"Story: Read my own app data / A removed or absent membership has no exportable profile","recordConsentExport":"Story: Read my own app data / A removed or absent membership has no exportable profile"},"guards":{"beginPrivacyRequest":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","recordLeaveConsent":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","recordAppForget":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","checkErasureOwner":"Story: Erase my account / Erasure follows the authorized person across a number change","recordAccountCleanup":"Story: Erase my account / Erasure follows the authorized person across a number change","recordAccountErasure":"Story: Erase my account / Erasure follows the authorized person across a number change","checkAppExport":"Story: Read my own app data / A removed or absent membership has no exportable profile","recordConsentExport":"Story: Read my own app data / A removed or absent membership has no exportable profile"},"schemas":{"PrivacyOperation":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","PrivacyPhase":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","PrivacyRequest":"Story: Leave one app and keep my other memberships / A leave records app consent before cleanup","PrivacySupportOperation":"Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app","PrivacySupportScope":"Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app","PrivacySupportDecision":"Story: Staff carry out an export or erasure request sent to support / Staff act only on the confirmed person after a fresh code from the number"}};

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) */
export const initial: PrivacyRequest = { phase: "AwaitingOperation", operation: "LeaveApp", optedOut: false, ownerChecked: false, cleanupDone: false, includeMembership: false, membershipBound: false };
/** Story: Staff carry out an export or erasure request sent to support / Only a global admin with a stated reason opens or confirms a support request (spec/accountPrivacy.md) */
export const privacySupportReasonMin: number = 5;
/** Story: Staff carry out an export or erasure request sent to support / Only a global admin with a stated reason opens or confirms a support request (spec/accountPrivacy.md) */
export const privacySupportReasonMax: number = 500;
/** Story: Staff carry out an export or erasure request sent to support / Staff act only on the confirmed person after a fresh code from the number (spec/accountPrivacy.md) */
export const privacySupportWindowMs: number = 1800000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PrivacyRequest): boolean {
  return alwaysLeaveRecordsConsent(current) && alwaysErasureRequiresCleanup(current) && alwaysExportNeedsMembership(current);
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canBeginPrivacyRequest(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingOperation";
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function beginPrivacyRequest(privacy: PrivacyRequest, operation: PrivacyOperation): PrivacyRequest {
  //@ ensures (inv(privacy) && canBeginPrivacyRequest(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canBeginPrivacyRequest(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canBeginPrivacyRequest(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...initial, operation: operation, phase: operation === "LeaveApp" ? "AwaitingLeaveConsent" : (operation === "DeleteAccount" ? "AwaitingAccountOwner" : "AwaitingAppExport") };
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function hasScopedMembership(hasPerson: boolean, hasMembership: boolean, removed: boolean): boolean {
  return hasPerson && hasMembership && !removed;
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function appLeaveBindingCurrent(verifiedOwner: string, currentOwner: string, held: boolean, verifiedAt: number, requestedAt: number): boolean {
  return verifiedPrivacyOwnerMatches(verifiedOwner, currentOwner, held) && verifiedAt <= requestedAt;
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function appLeaveMemberCurrent(expectedMember: string, currentMember: string, joinedAt: number, requestedAt: number): boolean {
  return expectedMember === "" || (expectedMember === currentMember && joinedAt <= requestedAt);
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canRecordLeaveConsent(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingLeaveConsent" && privacy.operation === "LeaveApp";
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function recordLeaveConsent(privacy: PrivacyRequest, recorded: boolean, membershipBound: boolean): PrivacyRequest {
  //@ ensures (inv(privacy) && canRecordLeaveConsent(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canRecordLeaveConsent(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canRecordLeaveConsent(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...privacy, optedOut: recorded, membershipBound: recorded && membershipBound, phase: !recorded ? "RefusedPrivacyRequest" : (membershipBound ? "AwaitingAppForget" : "CompletePrivacyRequest") };
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawLeaveNeverPredatesPhoneBinding(owner: string, verifiedAt: number, requestedAt: number): boolean {
  //@ ensures \result === true
  return !(requestedAt < verifiedAt) || !appLeaveBindingCurrent(owner, owner, false, verifiedAt, requestedAt);
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canRecordAppForget(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingAppForget" && privacy.operation === "LeaveApp" && privacy.optedOut && privacy.membershipBound;
}

/** Story: Leave one app and keep my other memberships / A leave records app consent before cleanup (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function recordAppForget(privacy: PrivacyRequest): PrivacyRequest {
  //@ ensures (inv(privacy) && canRecordAppForget(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canRecordAppForget(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canRecordAppForget(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...privacy, phase: "CompletePrivacyRequest" };
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function verifiedPrivacyOwnerMatches(verifiedOwner: string, currentOwner: string, held: boolean): boolean {
  return !held && verifiedOwner === currentOwner;
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function hasAgeToPreserve(hasPerson: boolean, hasLowestAge: boolean): boolean {
  return hasPerson && hasLowestAge;
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function phoneErasureAllowed(personBound: boolean, hasCurrentOwner: boolean, staffRelease: boolean, exactHeldBinding: boolean): boolean {
  return staffRelease ? personBound && exactHeldBinding : personBound === hasCurrentOwner;
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawUnboundErasureCannotRemoveAnOwner(staffRelease: boolean, exactHeldBinding: boolean): boolean {
  //@ ensures \result === true
  return !phoneErasureAllowed(false, true, staffRelease, exactHeldBinding);
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canCheckErasureOwner(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingAccountOwner" && privacy.operation === "DeleteAccount";
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function checkErasureOwner(privacy: PrivacyRequest, authorityCurrent: boolean): PrivacyRequest {
  //@ ensures (inv(privacy) && canCheckErasureOwner(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canCheckErasureOwner(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canCheckErasureOwner(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...privacy, phase: authorityCurrent ? "AwaitingAccountCleanup" : "RefusedPrivacyRequest", ownerChecked: authorityCurrent };
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canRecordAccountCleanup(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingAccountCleanup" && privacy.operation === "DeleteAccount" && privacy.ownerChecked;
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function recordAccountCleanup(privacy: PrivacyRequest): PrivacyRequest {
  //@ ensures (inv(privacy) && canRecordAccountCleanup(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canRecordAccountCleanup(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canRecordAccountCleanup(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...privacy, phase: "AwaitingAccountErasure", cleanupDone: true };
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canRecordAccountErasure(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingAccountErasure" && privacy.operation === "DeleteAccount" && privacy.ownerChecked && privacy.cleanupDone;
}

/** Story: Erase my account / Erasure follows the authorized person across a number change (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function recordAccountErasure(privacy: PrivacyRequest, committed: boolean): PrivacyRequest {
  //@ ensures (inv(privacy) && canRecordAccountErasure(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canRecordAccountErasure(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canRecordAccountErasure(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...privacy, phase: committed ? "CompletePrivacyRequest" : "RefusedPrivacyRequest" };
}

/** Story: Read my own app data / A removed or absent membership has no exportable profile (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawHeldPhoneCannotExport(verifiedOwner: string, currentOwner: string): boolean {
  //@ ensures \result === true
  return !verifiedPrivacyOwnerMatches(verifiedOwner, currentOwner, true);
}

/** Story: Read my own app data / A removed or absent membership has no exportable profile (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawUnboundExportNeedsUnownedPhone(currentOwner: string, held: boolean): boolean {
  //@ ensures \result === true
  return !verifiedPrivacyOwnerMatches("", currentOwner, held) || (currentOwner === "" && !held);
}

/** Story: Read my own app data / A removed or absent membership has no exportable profile (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canCheckAppExport(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingAppExport" && privacy.operation === "ExportApp";
}

/** Story: Read my own app data / A removed or absent membership has no exportable profile (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function checkAppExport(privacy: PrivacyRequest, membershipBound: boolean): PrivacyRequest {
  //@ ensures (inv(privacy) && canCheckAppExport(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canCheckAppExport(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canCheckAppExport(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...privacy, phase: "AwaitingConsentExport", membershipBound: membershipBound, includeMembership: membershipBound };
}

/** Story: Read my own app data / A removed or absent membership has no exportable profile (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function canRecordConsentExport(privacy: PrivacyRequest): boolean {
  return privacy.phase === "AwaitingConsentExport" && privacy.operation === "ExportApp";
}

/** Story: Read my own app data / A removed or absent membership has no exportable profile (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function recordConsentExport(privacy: PrivacyRequest): PrivacyRequest {
  //@ ensures (inv(privacy) && canRecordConsentExport(privacy)) ==> alwaysLeaveRecordsConsent(\result)
  //@ ensures (inv(privacy) && canRecordConsentExport(privacy)) ==> alwaysErasureRequiresCleanup(\result)
  //@ ensures (inv(privacy) && canRecordConsentExport(privacy)) ==> alwaysExportNeedsMembership(\result)
  return { ...privacy, phase: "CompletePrivacyRequest" };
}

/** Story: Read my own app data / An export includes the member's own facts and photo metadata (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function memberExportFacetAllowed(visibility: string, status: string, provenance: string, facetSource: string, isAppearance: boolean): boolean {
  return !isAppearance && (visibility !== "agent_private" || (status === "confirmed" && (provenance === "said" || facetSource === "gmail" || facetSource === "google_calendar")));
}

/** Story: Read my own app data / An export includes the member's own facts and photo metadata (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawAppearanceNeverAppearsInExport(visibility: string, status: string, provenance: string, facetSource: string): boolean {
  //@ ensures \result === true
  return !memberExportFacetAllowed(visibility, status, provenance, facetSource, true);
}

/** Story: Read my own app data / An export includes the member's own facts and photo metadata (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawPrivateExportNeedsConfirmation(provenance: string, facetSource: string, isAppearance: boolean): boolean {
  //@ ensures \result === true
  return !memberExportFacetAllowed("agent_private", "proposed", provenance, facetSource, isAppearance);
}

/** Story: Read my own app data / An export includes the member's own gathering responses (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function memberExportGatheringsAllowed(app: string, membershipBound: boolean): boolean {
  return app === "ntwrk" && membershipBound;
}

/** Story: Read my own app data / The service completes each operation in its own scope (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function alwaysLeaveRecordsConsent(privacy: PrivacyRequest): boolean {
  return !(privacy.operation === "LeaveApp" && (privacy.phase === "AwaitingAppForget" || privacy.phase === "CompletePrivacyRequest")) || privacy.optedOut;
}

/** Story: Read my own app data / The service completes each operation in its own scope (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function alwaysErasureRequiresCleanup(privacy: PrivacyRequest): boolean {
  return !(privacy.operation === "DeleteAccount" && (privacy.phase === "AwaitingAccountErasure" || privacy.phase === "CompletePrivacyRequest")) || (privacy.ownerChecked && privacy.cleanupDone);
}

/** Story: Read my own app data / The service completes each operation in its own scope (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function alwaysExportNeedsMembership(privacy: PrivacyRequest): boolean {
  return !(privacy.operation === "ExportApp" && privacy.includeMembership) || privacy.membershipBound;
}

/** Story: Read my own app data / The service completes each operation in its own scope (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawRemovedMembershipIsExcluded(hasPerson: boolean, hasMembership: boolean): boolean {
  //@ ensures \result === true
  return !hasScopedMembership(hasPerson, hasMembership, true);
}

/** Story: Read my own app data / The service completes each operation in its own scope (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function sometimesLeavesApp(privacy: PrivacyRequest): boolean {
  return privacy.operation === "LeaveApp" && privacy.phase === "CompletePrivacyRequest" && privacy.membershipBound;
}

/** Story: Read my own app data / The service completes each operation in its own scope (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function sometimesErasesAccount(privacy: PrivacyRequest): boolean {
  return privacy.operation === "DeleteAccount" && privacy.phase === "CompletePrivacyRequest";
}

/** Story: Read my own app data / The service completes each operation in its own scope (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function sometimesExportsMembership(privacy: PrivacyRequest): boolean {
  return privacy.operation === "ExportApp" && privacy.phase === "CompletePrivacyRequest" && privacy.includeMembership;
}

/** Story: Staff carry out an export or erasure request sent to support / Only a global admin with a stated reason opens or confirms a support request (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function privacySupportAllowed(globalRoles: string[], reasonLength: number): boolean {
  return globalRoles.includes("admin") && reasonLength >= privacySupportReasonMin && reasonLength <= privacySupportReasonMax;
}

/** Story: Staff carry out an export or erasure request sent to support / Only a global admin with a stated reason opens or confirms a support request (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawSupportWithoutGlobalAdminRefused(globalRoles: string[], reasonLength: number): boolean {
  //@ ensures \result === true
  return !(!globalRoles.includes("admin")) || !privacySupportAllowed(globalRoles, reasonLength);
}

/** Story: Staff carry out an export or erasure request sent to support / Only a global admin with a stated reason opens or confirms a support request (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawSupportReasonOutsideBoundsRefused(globalRoles: string[], reasonLength: number): boolean {
  //@ ensures \result === true
  return !(reasonLength < privacySupportReasonMin || reasonLength > privacySupportReasonMax) || !privacySupportAllowed(globalRoles, reasonLength);
}

/** Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function privacySupportScopeAllowed(operation: PrivacySupportOperation, scope: PrivacySupportScope): boolean {
  return operation === "SupportExport" || scope === "SupportEveryApp";
}

/** Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function privacySupportExportApps(scope: PrivacySupportScope, app: string, apps: string[]): string[] {
  return scope === "SupportEveryApp" ? apps : apps.filter((a: string) => a === app);
}

/** Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawOneAppExportStaysInItsApp(app: string, apps: string[]): boolean {
  //@ ensures \result === true
  return !privacySupportExportApps("SupportOneApp", app, apps).some((a: string) => !(a === app));
}

/** Story: Staff carry out an export or erasure request sent to support / A support export covers one app or every app, and an erasure covers every app (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawEraseCoversEveryApp(scope: PrivacySupportScope): boolean {
  //@ ensures \result === true
  return !privacySupportScopeAllowed("SupportErase", scope) || scope === "SupportEveryApp";
}

/** Story: Staff carry out an export or erasure request sent to support / Staff act only on the confirmed person after a fresh code from the number (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function privacySupportOpen(elapsedMs: number): boolean {
  return elapsedMs >= 0 && elapsedMs < privacySupportWindowMs;
}

/** Story: Staff carry out an export or erasure request sent to support / Staff act only on the confirmed person after a fresh code from the number (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function privacySupportDecision(sameRequest: boolean, completed: boolean, elapsedMs: number, echoedPerson: boolean, ownerCurrent: boolean, codeVerified: boolean): PrivacySupportDecision {
  return !sameRequest ? "SupportUnavailable" : (completed ? "SupportAlreadyDone" : (!privacySupportOpen(elapsedMs) ? "SupportUnavailable" : (!echoedPerson || !ownerCurrent ? "SupportTargetChanged" : (!codeVerified ? "SupportCodeRefused" : "SupportProceeds"))));
}

/** Story: Staff carry out an export or erasure request sent to support / Staff act only on the confirmed person after a fresh code from the number (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawSupportProceedsOnlyForTheConfirmedHolder(sameRequest: boolean, completed: boolean, elapsedMs: number, echoedPerson: boolean, ownerCurrent: boolean, codeVerified: boolean): boolean {
  //@ ensures \result === true
  return !(privacySupportDecision(sameRequest, completed, elapsedMs, echoedPerson, ownerCurrent, codeVerified) === "SupportProceeds") || (sameRequest && !completed && privacySupportOpen(elapsedMs) && echoedPerson && ownerCurrent && codeVerified);
}

/** Story: Staff carry out an export or erasure request sent to support / Staff act only on the confirmed person after a fresh code from the number (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawCompletedSupportRequestNeverActsAgain(elapsedMs: number, echoedPerson: boolean, ownerCurrent: boolean, codeVerified: boolean): boolean {
  //@ ensures \result === true
  return privacySupportDecision(true, true, elapsedMs, echoedPerson, ownerCurrent, codeVerified) === "SupportAlreadyDone";
}

/** Story: Staff carry out an export or erasure request sent to support / A support request runs the member's own export or account erasure (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function privacySupportOperation(operation: PrivacySupportOperation): PrivacyOperation {
  return operation === "SupportErase" ? "DeleteAccount" : "ExportApp";
}

/** Story: Staff carry out an export or erasure request sent to support / A support request runs the member's own export or account erasure (spec/accountPrivacy.md) @throws {never} */
//@ pure
export function lawSupportUsesMemberOperation(operation: PrivacySupportOperation): boolean {
  //@ ensures \result === true
  return (beginPrivacyRequest(initial, privacySupportOperation(operation)).phase as PrivacyPhase) === (operation === "SupportErase" ? "AwaitingAccountOwner" : "AwaitingAppExport");
}

function adapter_field_accountPrivacy(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PrivacyRequest, event: Event): boolean {
  if (event.type === "beginPrivacyRequest") return canBeginPrivacyRequest(current);
  if (event.type === "recordLeaveConsent") return canRecordLeaveConsent(current);
  if (event.type === "recordAppForget") return canRecordAppForget(current);
  if (event.type === "checkErasureOwner") return canCheckErasureOwner(current);
  if (event.type === "recordAccountCleanup") return canRecordAccountCleanup(current);
  if (event.type === "recordAccountErasure") return canRecordAccountErasure(current);
  if (event.type === "checkAppExport") return canCheckAppExport(current);
  if (event.type === "recordConsentExport") return canRecordConsentExport(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PrivacyRequest, event: Event): PrivacyRequest {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "beginPrivacyRequest") return canBeginPrivacyRequest(current) ? beginPrivacyRequest(current, event.operation) : current;
  if (event.type === "recordLeaveConsent") return canRecordLeaveConsent(current) ? recordLeaveConsent(current, event.recorded, event.membershipBound) : current;
  if (event.type === "recordAppForget") return canRecordAppForget(current) ? recordAppForget(current) : current;
  if (event.type === "checkErasureOwner") return canCheckErasureOwner(current) ? checkErasureOwner(current, event.authorityCurrent) : current;
  if (event.type === "recordAccountCleanup") return canRecordAccountCleanup(current) ? recordAccountCleanup(current) : current;
  if (event.type === "recordAccountErasure") return canRecordAccountErasure(current) ? recordAccountErasure(current, event.committed) : current;
  if (event.type === "checkAppExport") return canCheckAppExport(current) ? checkAppExport(current, event.membershipBound) : current;
  if (event.type === "recordConsentExport") return canRecordConsentExport(current) ? recordConsentExport(current) : current;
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
    if (type === "beginPrivacyRequest") { const r0 = Object.hasOwn(raw, "operation") ? raw["operation"] : undefined; const p0 = (r0 === "LeaveApp" || r0 === "DeleteAccount" || r0 === "ExportApp") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "beginPrivacyRequest", operation: p0 }; }
    if (type === "recordLeaveConsent") { const r0 = Object.hasOwn(raw, "recorded") ? raw["recorded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "membershipBound") ? raw["membershipBound"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordLeaveConsent", recorded: p0, membershipBound: p1 }; }
    if (type === "recordAppForget") return { type: "recordAppForget" };
    if (type === "checkErasureOwner") { const r0 = Object.hasOwn(raw, "authorityCurrent") ? raw["authorityCurrent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkErasureOwner", authorityCurrent: p0 }; }
    if (type === "recordAccountCleanup") return { type: "recordAccountCleanup" };
    if (type === "recordAccountErasure") { const r0 = Object.hasOwn(raw, "committed") ? raw["committed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordAccountErasure", committed: p0 }; }
    if (type === "checkAppExport") { const r0 = Object.hasOwn(raw, "membershipBound") ? raw["membershipBound"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkAppExport", membershipBound: p0 }; }
    if (type === "recordConsentExport") return { type: "recordConsentExport" };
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
export function parseState(x: unknown): PrivacyRequest | undefined {
  try {
    const parse_PrivacyRequest = (v: unknown): PrivacyRequest | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_accountPrivacy(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingOperation" || f0_r0 === "AwaitingLeaveConsent" || f0_r0 === "AwaitingAppForget" || f0_r0 === "AwaitingAccountOwner" || f0_r0 === "AwaitingAccountCleanup" || f0_r0 === "AwaitingAccountErasure" || f0_r0 === "AwaitingAppExport" || f0_r0 === "AwaitingConsentExport" || f0_r0 === "CompletePrivacyRequest" || f0_r0 === "RefusedPrivacyRequest") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_accountPrivacy(o0, "operation"); const f0_v1 = (f0_r1 === "LeaveApp" || f0_r1 === "DeleteAccount" || f0_r1 === "ExportApp") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_accountPrivacy(o0, "optedOut"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_accountPrivacy(o0, "ownerChecked"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_accountPrivacy(o0, "cleanupDone"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_accountPrivacy(o0, "includeMembership"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_accountPrivacy(o0, "membershipBound"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { phase: f0_v0, operation: f0_v1, optedOut: f0_v2, ownerChecked: f0_v3, cleanupDone: f0_v4, includeMembership: f0_v5, membershipBound: f0_v6 }; };
    const parsed: PrivacyRequest | undefined = parse_PrivacyRequest(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PrivacyRequest {
  //@ ensures inv(\result)
  return initial;
}
