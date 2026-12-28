// GENERATED from spec/profileFactEdit.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose (spec/profileFactEdit.md) */
export type ProfileFactEditOperation = "CorrectFact" | "RemoveFact" | "ChangeFactScope";
/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) */
export type ProfileFactEditPhase = "NoProfileFactDraft" | "AwaitingProfileFactConfirmation" | "AppliedProfileFactEdit" | "ClosedProfileFactDraft";
/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) */
export interface ProfileFactEdit { phase: ProfileFactEditPhase; operation: ProfileFactEditOperation; stagedAt: number }
/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) */
export interface ProfileFactEditStageFacts { direct: boolean; ownerCurrent: boolean; exactFact: boolean; operationAllowed: boolean; validInput: boolean }
/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) */
export interface ProfileFactEditApplyFacts { direct: boolean; ownerCurrent: boolean; exactDraft: boolean; exactFact: boolean; unchanged: boolean; operationAllowed: boolean; stagedAt: number; now: number }
/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) */
export type ProfileFactEditDisablesSourceReplayProfileFactEditOperation = Extract<ProfileFactEditOperation, "CorrectFact" | "RemoveFact">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "stageProfileFact"; stageFacts: ProfileFactEditStageFacts; operation: ProfileFactEditOperation; stagedAt: number }
  | { type: "confirmProfileFact"; applyFacts: ProfileFactEditApplyFacts }
  | { type: "closeProfileFact"; now: number; exactCancellation: boolean }
  | { type: "replayProfileFact"; direct: boolean; ownerCurrent: boolean; exactReceipt: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/profileFactEdit.md","transitions":{"stageProfileFact":"Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact","confirmProfileFact":"Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact","closeProfileFact":"Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change","replayProfileFact":"Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change"},"guards":{"stageProfileFact":"Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact","confirmProfileFact":"Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact","closeProfileFact":"Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change","replayProfileFact":"Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change"},"schemas":{"ProfileFactEditOperation":"Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose","ProfileFactEditPhase":"Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact","ProfileFactEdit":"Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact","ProfileFactEditStageFacts":"Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact","ProfileFactEditApplyFacts":"Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact","ProfileFactEditDisablesSourceReplayProfileFactEditOperation":"Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact"}};

/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) */
export const initial: ProfileFactEdit = { phase: "NoProfileFactDraft", operation: "CorrectFact", stagedAt: 0 };
/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) */
export const profileFactEditTtlMs: number = 900000;
/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) */
export const validStage: ProfileFactEditStageFacts = { direct: true, ownerCurrent: true, exactFact: true, operationAllowed: true, validInput: true };
/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) */
export const validApply: ProfileFactEditApplyFacts = { direct: true, ownerCurrent: true, exactDraft: true, exactFact: true, unchanged: true, operationAllowed: true, stagedAt: 0, now: 1 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ProfileFactEdit): boolean {
  return alwaysProfileFactDraftHasStagingTime(current);
}

/** Story: Review my facts and approve a specific change / Only a direct request from the current app member can show their saved facts (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditMayRead(direct: boolean, ownerCurrent: boolean, sameApp: boolean): boolean {
  return direct && ownerCurrent && sameApp;
}

/** Story: Review my facts and approve a specific change / Only a direct request from the current app member can show their saved facts (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function lawProfileFactReadRequiresCurrentOwner(direct: boolean, sameApp: boolean): boolean {
  //@ ensures \result === true
  return !profileFactEditMayRead(direct, false, sameApp);
}

/** Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactScopeRank(scope: string): number {
  return scope === "agent_private" ? 1 : (scope === "matchable" ? 2 : (scope === "shareable" ? 3 : 0));
}

/** Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditScopeSupported(scope: string): boolean {
  return profileFactScopeRank(scope) > 0;
}

/** Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditNarrower(currentScope: string, proposedScope: string): boolean {
  return (currentScope === "opportunity_specific" && proposedScope === "agent_private") || (profileFactEditScopeSupported(proposedScope) && profileFactScopeRank(proposedScope) < profileFactScopeRank(currentScope));
}

/** Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditOperationAllowed(operation: ProfileFactEditOperation, policyOwned: boolean, sensitiveInferred: boolean, currentScope: string, proposedScope: string): boolean {
  return !policyOwned && (profileFactEditScopeSupported(currentScope) || currentScope === "opportunity_specific") && (operation !== "ChangeFactScope" ? true : (sensitiveInferred || currentScope === "opportunity_specific" ? profileFactEditNarrower(currentScope, proposedScope) : profileFactEditScopeSupported(proposedScope) && currentScope !== proposedScope));
}

/** Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function lawProfileFactEditPreservesPolicy(operation: ProfileFactEditOperation, sensitiveInferred: boolean, currentScope: string, proposedScope: string): boolean {
  //@ ensures \result === true
  return !profileFactEditOperationAllowed(operation, true, sensitiveInferred, currentScope, proposedScope);
}

/** Story: Review my facts and approve a specific change / The policy for the current fact decides which edits the owner can propose (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function lawSensitiveProfileFactScopeOnlyNarrows(currentScope: string, proposedScope: string): boolean {
  //@ ensures \result === true
  return !profileFactEditOperationAllowed("ChangeFactScope", false, true, currentScope, proposedScope) || profileFactEditNarrower(currentScope, proposedScope);
}

/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditDraftCurrent(stagedAt: number, now: number): boolean {
  return stagedAt >= 0 && now >= stagedAt && exact_profileFactEdit(now - stagedAt) < profileFactEditTtlMs;
}

/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditMayStage(stageFacts: ProfileFactEditStageFacts): boolean {
  return stageFacts.direct && stageFacts.ownerCurrent && stageFacts.exactFact && stageFacts.operationAllowed && stageFacts.validInput;
}

/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function canStageProfileFact(draft: ProfileFactEdit, stageFacts: ProfileFactEditStageFacts, operation: ProfileFactEditOperation, stagedAt: number): boolean {
  return stagedAt >= 0 && profileFactEditMayStage(stageFacts);
}

/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function stageProfileFact(draft: ProfileFactEdit, stageFacts: ProfileFactEditStageFacts, operation: ProfileFactEditOperation, stagedAt: number): ProfileFactEdit {
  //@ ensures (inv(draft) && canStageProfileFact(draft, stageFacts, operation, stagedAt)) ==> alwaysProfileFactDraftHasStagingTime(\result)
  //@ ensures (inv(draft) && canStageProfileFact(draft, stageFacts, operation, stagedAt)) ==> stepProfileFactApplyNeedsPendingDraft(draft, "stageProfileFact", \result)
  //@ ensures (inv(draft) && canStageProfileFact(draft, stageFacts, operation, stagedAt)) ==> stepProfileFactReplayKeepsState(draft, "stageProfileFact", \result)
  return canStageProfileFact(draft, stageFacts, operation, stagedAt) ? ({ phase: "AwaitingProfileFactConfirmation", operation: operation, stagedAt: stagedAt } as ProfileFactEdit) : draft;
}

/** Story: Review my facts and approve a specific change / An explicit command stages one exact draft without writing the fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function sometimesProfileFactDraftStaged(draft: ProfileFactEdit): boolean {
  return draft.phase === "AwaitingProfileFactConfirmation";
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditMayApply(applyFacts: ProfileFactEditApplyFacts): boolean {
  return applyFacts.direct && applyFacts.ownerCurrent && applyFacts.exactDraft && applyFacts.exactFact && applyFacts.unchanged && applyFacts.operationAllowed && profileFactEditDraftCurrent(applyFacts.stagedAt, applyFacts.now);
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditClearsDerived(operation: ProfileFactEditOperation): boolean {
  return operation === "CorrectFact" || operation === "RemoveFact" || operation === "ChangeFactScope";
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditDisablesSourceReplay(operation: ProfileFactEditOperation): boolean {
  return operation === "CorrectFact" || operation === "RemoveFact";
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function canConfirmProfileFact(draft: ProfileFactEdit, applyFacts: ProfileFactEditApplyFacts): boolean {
  return draft.phase === "AwaitingProfileFactConfirmation" && applyFacts.stagedAt === draft.stagedAt && profileFactEditMayApply(applyFacts);
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function confirmProfileFact(draft: ProfileFactEdit, applyFacts: ProfileFactEditApplyFacts): ProfileFactEdit {
  //@ ensures (inv(draft) && canConfirmProfileFact(draft, applyFacts)) ==> alwaysProfileFactDraftHasStagingTime(\result)
  //@ ensures (inv(draft) && canConfirmProfileFact(draft, applyFacts)) ==> stepProfileFactApplyNeedsPendingDraft(draft, "confirmProfileFact", \result)
  //@ ensures (inv(draft) && canConfirmProfileFact(draft, applyFacts)) ==> stepProfileFactReplayKeepsState(draft, "confirmProfileFact", \result)
  return canConfirmProfileFact(draft, applyFacts) ? ({ ...draft, phase: "AppliedProfileFactEdit" } as ProfileFactEdit) : draft;
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function lawProfileFactEditNeedsExactCurrentConfirmation(applyFacts: ProfileFactEditApplyFacts): boolean {
  //@ ensures \result === true
  return !profileFactEditMayApply(applyFacts) || (applyFacts.direct && applyFacts.ownerCurrent && applyFacts.exactDraft && applyFacts.exactFact && applyFacts.unchanged && profileFactEditDraftCurrent(applyFacts.stagedAt, applyFacts.now));
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function lawChangedProfileFactClearsDerivationAndOldEvidence(operation: ProfileFactEditOperation): boolean {
  //@ ensures \result === true
  return !(operation === "CorrectFact" || operation === "RemoveFact") || (profileFactEditClearsDerived(operation) && profileFactEditDisablesSourceReplay(operation));
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function stepProfileFactApplyNeedsPendingDraft(before: ProfileFactEdit, via: string, after: ProfileFactEdit): boolean {
  return !(via === "confirmProfileFact" && !equal_profileFactEdit(after, before)) || before.phase === "AwaitingProfileFactConfirmation";
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function sometimesProfileFactCorrected(draft: ProfileFactEdit): boolean {
  return draft.phase === "AppliedProfileFactEdit" && draft.operation === "CorrectFact";
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function sometimesProfileFactRemoved(draft: ProfileFactEdit): boolean {
  return draft.phase === "AppliedProfileFactEdit" && draft.operation === "RemoveFact";
}

/** Story: Review my facts and approve a specific change / Confirmation must match the current draft and the unchanged saved fact (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function sometimesProfileFactScopeChanged(draft: ProfileFactEdit): boolean {
  return draft.phase === "AppliedProfileFactEdit" && draft.operation === "ChangeFactScope";
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditMayCancel(direct: boolean, ownerCurrent: boolean, exactDraft: boolean): boolean {
  return direct && ownerCurrent && exactDraft;
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function profileFactEditMayReplay(direct: boolean, ownerCurrent: boolean, exactReceipt: boolean): boolean {
  return direct && ownerCurrent && exactReceipt;
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function canCloseProfileFact(draft: ProfileFactEdit, now: number, exactCancellation: boolean): boolean {
  return draft.phase === "AwaitingProfileFactConfirmation" && (exactCancellation || exact_profileFactEdit(now - draft.stagedAt) >= profileFactEditTtlMs);
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function closeProfileFact(draft: ProfileFactEdit, now: number, exactCancellation: boolean): ProfileFactEdit {
  //@ ensures (inv(draft) && canCloseProfileFact(draft, now, exactCancellation)) ==> alwaysProfileFactDraftHasStagingTime(\result)
  //@ ensures (inv(draft) && canCloseProfileFact(draft, now, exactCancellation)) ==> stepProfileFactApplyNeedsPendingDraft(draft, "closeProfileFact", \result)
  //@ ensures (inv(draft) && canCloseProfileFact(draft, now, exactCancellation)) ==> stepProfileFactReplayKeepsState(draft, "closeProfileFact", \result)
  return canCloseProfileFact(draft, now, exactCancellation) ? ({ ...draft, phase: "ClosedProfileFactDraft" } as ProfileFactEdit) : draft;
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function canReplayProfileFact(draft: ProfileFactEdit, direct: boolean, ownerCurrent: boolean, exactReceipt: boolean): boolean {
  return draft.phase === "AppliedProfileFactEdit" && profileFactEditMayReplay(direct, ownerCurrent, exactReceipt);
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function replayProfileFact(draft: ProfileFactEdit, direct: boolean, ownerCurrent: boolean, exactReceipt: boolean): ProfileFactEdit {
  //@ ensures (inv(draft) && canReplayProfileFact(draft, direct, ownerCurrent, exactReceipt)) ==> alwaysProfileFactDraftHasStagingTime(\result)
  //@ ensures (inv(draft) && canReplayProfileFact(draft, direct, ownerCurrent, exactReceipt)) ==> stepProfileFactApplyNeedsPendingDraft(draft, "replayProfileFact", \result)
  //@ ensures (inv(draft) && canReplayProfileFact(draft, direct, ownerCurrent, exactReceipt)) ==> stepProfileFactReplayKeepsState(draft, "replayProfileFact", \result)
  return draft;
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function alwaysProfileFactDraftHasStagingTime(draft: ProfileFactEdit): boolean {
  return !(draft.phase !== "NoProfileFactDraft") || draft.stagedAt >= 0;
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function stepProfileFactReplayKeepsState(before: ProfileFactEdit, via: string, after: ProfileFactEdit): boolean {
  return !(via === "replayProfileFact") || equal_profileFactEdit(after, before);
}

/** Story: Review my facts and approve a specific change / Cancellation, expiry and replay cannot make another change (spec/profileFactEdit.md) @throws {never} */
//@ pure
export function sometimesProfileFactDraftClosed(draft: ProfileFactEdit): boolean {
  return draft.phase === "ClosedProfileFactDraft";
}

function adapter_field_profileFactEdit(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ProfileFactEdit, event: Event): boolean {
  if (event.type === "stageProfileFact") return canStageProfileFact(current, event.stageFacts, event.operation, event.stagedAt);
  if (event.type === "confirmProfileFact") return canConfirmProfileFact(current, event.applyFacts);
  if (event.type === "closeProfileFact") return canCloseProfileFact(current, event.now, event.exactCancellation);
  if (event.type === "replayProfileFact") return canReplayProfileFact(current, event.direct, event.ownerCurrent, event.exactReceipt);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ProfileFactEdit, event: Event): ProfileFactEdit {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "stageProfileFact") return canStageProfileFact(current, event.stageFacts, event.operation, event.stagedAt) ? stageProfileFact(current, event.stageFacts, event.operation, event.stagedAt) : current;
  if (event.type === "confirmProfileFact") return canConfirmProfileFact(current, event.applyFacts) ? confirmProfileFact(current, event.applyFacts) : current;
  if (event.type === "closeProfileFact") return canCloseProfileFact(current, event.now, event.exactCancellation) ? closeProfileFact(current, event.now, event.exactCancellation) : current;
  if (event.type === "replayProfileFact") return canReplayProfileFact(current, event.direct, event.ownerCurrent, event.exactReceipt) ? replayProfileFact(current, event.direct, event.ownerCurrent, event.exactReceipt) : current;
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
    const parse_ProfileFactEditStageFacts = (v: unknown): ProfileFactEditStageFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "direct") ? o0["direct"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "ownerCurrent") ? o0["ownerCurrent"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "exactFact") ? o0["exactFact"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "operationAllowed") ? o0["operationAllowed"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "validInput") ? o0["validInput"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { direct: f0_v0, ownerCurrent: f0_v1, exactFact: f0_v2, operationAllowed: f0_v3, validInput: f0_v4 }; };
    const parse_ProfileFactEditApplyFacts = (v: unknown): ProfileFactEditApplyFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "direct") ? o0["direct"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "ownerCurrent") ? o0["ownerCurrent"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "exactDraft") ? o0["exactDraft"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "exactFact") ? o0["exactFact"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "unchanged") ? o0["unchanged"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "operationAllowed") ? o0["operationAllowed"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "stagedAt") ? o0["stagedAt"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "now") ? o0["now"] : undefined; const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; return { direct: f0_v0, ownerCurrent: f0_v1, exactDraft: f0_v2, exactFact: f0_v3, unchanged: f0_v4, operationAllowed: f0_v5, stagedAt: f0_v6, now: f0_v7 }; };
    if (type === "stageProfileFact") { const r0 = Object.hasOwn(raw, "stageFacts") ? raw["stageFacts"] : undefined; const p0 = parse_ProfileFactEditStageFacts(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "operation") ? raw["operation"] : undefined; const p1 = (r1 === "CorrectFact" || r1 === "RemoveFact" || r1 === "ChangeFactScope") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "stagedAt") ? raw["stagedAt"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "stageProfileFact", stageFacts: p0, operation: p1, stagedAt: p2 }; }
    if (type === "confirmProfileFact") { const r0 = Object.hasOwn(raw, "applyFacts") ? raw["applyFacts"] : undefined; const p0 = parse_ProfileFactEditApplyFacts(r0); if (p0 === undefined) return undefined; return { type: "confirmProfileFact", applyFacts: p0 }; }
    if (type === "closeProfileFact") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "exactCancellation") ? raw["exactCancellation"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "closeProfileFact", now: p0, exactCancellation: p1 }; }
    if (type === "replayProfileFact") { const r0 = Object.hasOwn(raw, "direct") ? raw["direct"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "ownerCurrent") ? raw["ownerCurrent"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "exactReceipt") ? raw["exactReceipt"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "replayProfileFact", direct: p0, ownerCurrent: p1, exactReceipt: p2 }; }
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
export function parseState(x: unknown): ProfileFactEdit | undefined {
  try {
    const parse_ProfileFactEdit = (v: unknown): ProfileFactEdit | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_profileFactEdit(o0, "phase"); const f0_v0 = (f0_r0 === "NoProfileFactDraft" || f0_r0 === "AwaitingProfileFactConfirmation" || f0_r0 === "AppliedProfileFactEdit" || f0_r0 === "ClosedProfileFactDraft") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_profileFactEdit(o0, "operation"); const f0_v1 = (f0_r1 === "CorrectFact" || f0_r1 === "RemoveFact" || f0_r1 === "ChangeFactScope") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_profileFactEdit(o0, "stagedAt"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, operation: f0_v1, stagedAt: f0_v2 }; };
    const parsed: ProfileFactEdit | undefined = parse_ProfileFactEdit(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ProfileFactEdit {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_profileFactEdit(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_profileFactEdit(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_profileFactEdit(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_profileFactEdit((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
