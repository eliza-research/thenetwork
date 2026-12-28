// GENERATED from spec/boundedHelp.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Ask for manageable help without unexpected contact / A direct home-entry request goes to staff before contacting helpers (spec/boundedHelp.md) */
export type BoundedHelpRoute = "SearchPublicHelp" | "ReviewHomeEntryHelp" | "RefuseHighRiskHelp";
/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) */
export type HomeHelpTask = "MoveFurniture" | "CarryBoxes";
/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) */
export type HomeHelpAlternative = "NoSuitableService" | "ServiceUnavailable" | "MemberDeclinedService";
/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) */
export type HomeHelpPhase = "NotSubmitted" | "AwaitingHelpers" | "AwaitingReview" | "Approved" | "Closed";
/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) */
export interface HomeHelpPlan { phase: HomeHelpPhase; revision: number; expiresAt: number; rosterKey: string }

/** One variant per transition in the spec. */
export type Event =
  | { type: "submitHomeHelp"; draftAllowed: boolean; expiresAt: number }
  | { type: "setHomeHelpRoster"; now: number; revision: number; rosterKey: string; rosterAllowed: boolean }
  | { type: "reviseHomeHelp"; now: number; revision: number; draftAllowed: boolean; expiresAt: number }
  | { type: "approveHomeHelp"; now: number; revision: number; rosterKey: string; reviewerAuthorized: boolean; rosterAllowed: boolean }
  | { type: "closeHomeHelp"; now: number; revision: number; authorized: boolean }
  | { type: "expireHomeHelp"; now: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/boundedHelp.md","transitions":{"submitHomeHelp":"Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service","setHomeHelpRoster":"Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval","reviseHomeHelp":"Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval","approveHomeHelp":"Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval","closeHomeHelp":"Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan","expireHomeHelp":"Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan"},"guards":{"submitHomeHelp":"Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service","setHomeHelpRoster":"Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval","reviseHomeHelp":"Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval","approveHomeHelp":"Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval","closeHomeHelp":"Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan","expireHomeHelp":"Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan"},"schemas":{"BoundedHelpRoute":"Story: Ask for manageable help without unexpected contact / A direct home-entry request goes to staff before contacting helpers","HomeHelpTask":"Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service","HomeHelpAlternative":"Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service","HomeHelpPhase":"Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service","HomeHelpPlan":"Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service"}};

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) */
export const initial: HomeHelpPlan = { phase: "NotSubmitted", revision: 0, expiresAt: 0, rosterKey: "" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: HomeHelpPlan): boolean {
  return alwaysSubmittedHomeHelpHasDeadline(current) && alwaysHomeHelpReviewHasFixedRoster(current);
}

/** Story: Ask for manageable help without unexpected contact / A direct home-entry request goes to staff before contacting helpers (spec/boundedHelp.md) @throws {never} */
//@ pure
export function boundedHelpRoute(highRisk: boolean, homeEntry: boolean): BoundedHelpRoute {
  return highRisk ? "RefuseHighRiskHelp" : (homeEntry ? "ReviewHomeEntryHelp" : "SearchPublicHelp");
}

/** Story: Ask for manageable help without unexpected contact / A direct home-entry request goes to staff before contacting helpers (spec/boundedHelp.md) @throws {never} */
//@ pure
export function openHomeHelpCase(adult: boolean, hasOpenCase: boolean): boolean {
  return adult && !hasOpenCase;
}

/** Story: Ask for manageable help without unexpected contact / A direct home-entry request goes to staff before contacting helpers (spec/boundedHelp.md) @throws {never} */
//@ pure
export function lawHomeHelpNeverUsesPublicSearch(highRisk: boolean): boolean {
  //@ ensures \result === true
  return boundedHelpRoute(highRisk, true) !== "SearchPublicHelp";
}

/** Story: Ask for manageable help without unexpected contact / A direct home-entry request goes to staff before contacting helpers (spec/boundedHelp.md) @throws {never} */
//@ pure
export function lawHighRiskHelpTakesPrecedence(homeEntry: boolean): boolean {
  //@ ensures \result === true
  return boundedHelpRoute(true, homeEntry) === "RefuseHighRiskHelp";
}

/** Story: Ask for manageable help without unexpected contact / An unfamiliar helper cannot be the only helper for home entry (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelperSetAllowed(helperCount: number, knownSingleton: boolean): boolean {
  return helperCount >= 2 || (helperCount === 1 && knownSingleton);
}

/** Story: Ask for manageable help without unexpected contact / An unfamiliar helper cannot be the only helper for home entry (spec/boundedHelp.md) @throws {never} */
//@ pure
export function needsSecondHomeHelper(homeEntry: boolean, requestedHelpers: number, knownSingleton: boolean): boolean {
  return homeEntry && requestedHelpers === 1 && !knownSingleton;
}

/** Story: Ask for manageable help without unexpected contact / An unfamiliar helper cannot be the only helper for home entry (spec/boundedHelp.md) @throws {never} */
//@ pure
export function boundedHelperCanRank(eligible: boolean, commonPresence: boolean): boolean {
  return eligible && commonPresence;
}

/** Story: Ask for manageable help without unexpected contact / An unfamiliar helper cannot be the only helper for home entry (spec/boundedHelp.md) @throws {never} */
//@ pure
export function lawBoundedHelperNeedsCommonPresence(eligible: boolean): boolean {
  //@ ensures \result === true
  return !boundedHelperCanRank(eligible, false);
}

/** Story: Ask for manageable help without unexpected contact / An unfamiliar helper cannot be the only helper for home entry (spec/boundedHelp.md) @throws {never} */
//@ pure
export function lawUnfamiliarHomeSingletonIsDisallowed(helperCount: number): boolean {
  //@ ensures \result === true
  return !(helperCount < 2) || !homeHelperSetAllowed(helperCount, false);
}

/** Story: Review a private home-help plan with a fixed roster / A moving-help offer comes from its own eligible member (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpOfferChangeAllowed(eligibleAdultOwner: boolean, explicitChoice: boolean): boolean {
  return eligibleAdultOwner && explicitChoice;
}

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpTaskKnown(task: string): boolean {
  return task === "MoveFurniture" || task === "CarryBoxes";
}

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpAlternativeKnown(alternative: string): boolean {
  return alternative === "NoSuitableService" || alternative === "ServiceUnavailable" || alternative === "MemberDeclinedService";
}

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpDraftAllowed(ownerEligible: boolean, detailsConfirmed: boolean, knownArea: boolean, alternativeChecked: boolean, now: number, expiresAt: number, startsAt: number, endsAt: number, effortMinutes: number): boolean {
  return ownerEligible && detailsConfirmed && knownArea && alternativeChecked && now < expiresAt && expiresAt <= startsAt && startsAt < endsAt && effortMinutes > 0 && exact_boundedHelp(effortMinutes * 60000) <= exact_boundedHelp(endsAt - startsAt);
}

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) @throws {never} */
//@ pure
export function canSubmitHomeHelp(plan: HomeHelpPlan, draftAllowed: boolean, expiresAt: number): boolean {
  return plan.phase === "NotSubmitted" && draftAllowed && expiresAt > 0;
}

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) @throws {never} */
//@ pure
export function submitHomeHelp(plan: HomeHelpPlan, draftAllowed: boolean, expiresAt: number): HomeHelpPlan {
  //@ ensures (inv(plan) && canSubmitHomeHelp(plan, draftAllowed, expiresAt)) ==> alwaysSubmittedHomeHelpHasDeadline(\result)
  //@ ensures (inv(plan) && canSubmitHomeHelp(plan, draftAllowed, expiresAt)) ==> alwaysHomeHelpReviewHasFixedRoster(\result)
  //@ ensures (inv(plan) && canSubmitHomeHelp(plan, draftAllowed, expiresAt)) ==> stepHomeHelpRevisionClearsApproval(plan, \result)
  //@ ensures (inv(plan) && canSubmitHomeHelp(plan, draftAllowed, expiresAt)) ==> stepClosedHomeHelpStaysClosed(plan, \result)
  return { phase: "AwaitingHelpers", revision: 1, expiresAt: expiresAt, rosterKey: "" };
}

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpOpen(plan: HomeHelpPlan, now: number): boolean {
  return (plan.phase === "AwaitingHelpers" || plan.phase === "AwaitingReview" || plan.phase === "Approved") && now < plan.expiresAt;
}

/** Story: Review a private home-help plan with a fixed roster / Intake keeps only structured home-help details after considering a service (spec/boundedHelp.md) @throws {never} */
//@ pure
export function alwaysSubmittedHomeHelpHasDeadline(plan: HomeHelpPlan): boolean {
  return !(plan.phase !== "NotSubmitted") || (plan.revision > 0 && plan.expiresAt > 0);
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpRosterAllowed(helperCount: number, knownSingleton: boolean, currentEligibility: boolean): boolean {
  return helperCount <= 3 && homeHelperSetAllowed(helperCount, knownSingleton) && currentEligibility;
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function canSetHomeHelpRoster(plan: HomeHelpPlan, now: number, revision: number, rosterKey: string, rosterAllowed: boolean): boolean {
  return homeHelpOpen(plan, now) && revision === plan.revision && rosterAllowed && rosterKey !== "" && rosterKey !== plan.rosterKey;
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function setHomeHelpRoster(plan: HomeHelpPlan, now: number, revision: number, rosterKey: string, rosterAllowed: boolean): HomeHelpPlan {
  //@ ensures (inv(plan) && canSetHomeHelpRoster(plan, now, revision, rosterKey, rosterAllowed)) ==> alwaysSubmittedHomeHelpHasDeadline(\result)
  //@ ensures (inv(plan) && canSetHomeHelpRoster(plan, now, revision, rosterKey, rosterAllowed)) ==> alwaysHomeHelpReviewHasFixedRoster(\result)
  //@ ensures (inv(plan) && canSetHomeHelpRoster(plan, now, revision, rosterKey, rosterAllowed)) ==> stepHomeHelpRevisionClearsApproval(plan, \result)
  //@ ensures (inv(plan) && canSetHomeHelpRoster(plan, now, revision, rosterKey, rosterAllowed)) ==> stepClosedHomeHelpStaysClosed(plan, \result)
  return { ...plan, phase: "AwaitingReview", revision: exact_boundedHelp(plan.revision + 1), rosterKey: rosterKey };
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function canReviseHomeHelp(plan: HomeHelpPlan, now: number, revision: number, draftAllowed: boolean, expiresAt: number): boolean {
  return homeHelpOpen(plan, now) && revision === plan.revision && draftAllowed && expiresAt > 0 && now < expiresAt && expiresAt <= plan.expiresAt;
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function reviseHomeHelp(plan: HomeHelpPlan, now: number, revision: number, draftAllowed: boolean, expiresAt: number): HomeHelpPlan {
  //@ ensures (inv(plan) && canReviseHomeHelp(plan, now, revision, draftAllowed, expiresAt)) ==> alwaysSubmittedHomeHelpHasDeadline(\result)
  //@ ensures (inv(plan) && canReviseHomeHelp(plan, now, revision, draftAllowed, expiresAt)) ==> alwaysHomeHelpReviewHasFixedRoster(\result)
  //@ ensures (inv(plan) && canReviseHomeHelp(plan, now, revision, draftAllowed, expiresAt)) ==> stepHomeHelpRevisionClearsApproval(plan, \result)
  //@ ensures (inv(plan) && canReviseHomeHelp(plan, now, revision, draftAllowed, expiresAt)) ==> stepClosedHomeHelpStaysClosed(plan, \result)
  return { phase: "AwaitingHelpers", revision: exact_boundedHelp(plan.revision + 1), expiresAt: expiresAt, rosterKey: "" };
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpRevisionMatches(plan: HomeHelpPlan, revision: number, rosterKey: string): boolean {
  return revision === plan.revision && rosterKey !== "" && rosterKey === plan.rosterKey;
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function canApproveHomeHelp(plan: HomeHelpPlan, now: number, revision: number, rosterKey: string, reviewerAuthorized: boolean, rosterAllowed: boolean): boolean {
  return plan.phase === "AwaitingReview" && homeHelpOpen(plan, now) && reviewerAuthorized && rosterAllowed && homeHelpRevisionMatches(plan, revision, rosterKey);
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function approveHomeHelp(plan: HomeHelpPlan, now: number, revision: number, rosterKey: string, reviewerAuthorized: boolean, rosterAllowed: boolean): HomeHelpPlan {
  //@ ensures (inv(plan) && canApproveHomeHelp(plan, now, revision, rosterKey, reviewerAuthorized, rosterAllowed)) ==> alwaysSubmittedHomeHelpHasDeadline(\result)
  //@ ensures (inv(plan) && canApproveHomeHelp(plan, now, revision, rosterKey, reviewerAuthorized, rosterAllowed)) ==> alwaysHomeHelpReviewHasFixedRoster(\result)
  //@ ensures (inv(plan) && canApproveHomeHelp(plan, now, revision, rosterKey, reviewerAuthorized, rosterAllowed)) ==> stepHomeHelpRevisionClearsApproval(plan, \result)
  //@ ensures (inv(plan) && canApproveHomeHelp(plan, now, revision, rosterKey, reviewerAuthorized, rosterAllowed)) ==> stepClosedHomeHelpStaysClosed(plan, \result)
  return { ...plan, phase: "Approved" };
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function homeHelpApprovalCurrent(plan: HomeHelpPlan, now: number, revision: number, rosterKey: string, rosterAllowed: boolean): boolean {
  return plan.phase === "Approved" && homeHelpOpen(plan, now) && rosterAllowed && homeHelpRevisionMatches(plan, revision, rosterKey);
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function lawHomeHelpApprovalNeedsExactRoster(plan: HomeHelpPlan, now: number, revision: number, rosterKey: string, rosterAllowed: boolean): boolean {
  //@ ensures \result === true
  return !homeHelpApprovalCurrent(plan, now, revision, rosterKey, rosterAllowed) || homeHelpRevisionMatches(plan, revision, rosterKey);
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function stepHomeHelpRevisionClearsApproval(before: HomeHelpPlan, after: HomeHelpPlan): boolean {
  return !(after.revision > before.revision) || after.phase !== "Approved";
}

/** Story: Review a private home-help plan with a fixed roster / Fix the roster before review and recheck it at approval (spec/boundedHelp.md) @throws {never} */
//@ pure
export function alwaysHomeHelpReviewHasFixedRoster(plan: HomeHelpPlan): boolean {
  return (plan.phase === "AwaitingReview" || plan.phase === "Approved") === (plan.rosterKey !== "");
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function canCloseHomeHelp(plan: HomeHelpPlan, now: number, revision: number, authorized: boolean): boolean {
  return homeHelpOpen(plan, now) && revision === plan.revision && authorized;
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function closeHomeHelp(plan: HomeHelpPlan, now: number, revision: number, authorized: boolean): HomeHelpPlan {
  //@ ensures (inv(plan) && canCloseHomeHelp(plan, now, revision, authorized)) ==> alwaysSubmittedHomeHelpHasDeadline(\result)
  //@ ensures (inv(plan) && canCloseHomeHelp(plan, now, revision, authorized)) ==> alwaysHomeHelpReviewHasFixedRoster(\result)
  //@ ensures (inv(plan) && canCloseHomeHelp(plan, now, revision, authorized)) ==> stepHomeHelpRevisionClearsApproval(plan, \result)
  //@ ensures (inv(plan) && canCloseHomeHelp(plan, now, revision, authorized)) ==> stepClosedHomeHelpStaysClosed(plan, \result)
  return { ...plan, phase: "Closed", rosterKey: "" };
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function canExpireHomeHelp(plan: HomeHelpPlan, now: number): boolean {
  return (plan.phase === "AwaitingHelpers" || plan.phase === "AwaitingReview" || plan.phase === "Approved") && now >= plan.expiresAt;
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function expireHomeHelp(plan: HomeHelpPlan, now: number): HomeHelpPlan {
  //@ ensures (inv(plan) && canExpireHomeHelp(plan, now)) ==> alwaysSubmittedHomeHelpHasDeadline(\result)
  //@ ensures (inv(plan) && canExpireHomeHelp(plan, now)) ==> alwaysHomeHelpReviewHasFixedRoster(\result)
  //@ ensures (inv(plan) && canExpireHomeHelp(plan, now)) ==> stepHomeHelpRevisionClearsApproval(plan, \result)
  //@ ensures (inv(plan) && canExpireHomeHelp(plan, now)) ==> stepClosedHomeHelpStaysClosed(plan, \result)
  return { ...plan, phase: "Closed", rosterKey: "" };
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function lawExpiredHomeHelpHasNoApproval(plan: HomeHelpPlan, revision: number, rosterKey: string, rosterAllowed: boolean): boolean {
  //@ ensures \result === true
  return !homeHelpApprovalCurrent(plan, plan.expiresAt, revision, rosterKey, rosterAllowed);
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function stepClosedHomeHelpStaysClosed(before: HomeHelpPlan, after: HomeHelpPlan): boolean {
  return !(before.phase === "Closed") || after.phase === "Closed";
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function sometimesHomeHelpCanReachReview(plan: HomeHelpPlan): boolean {
  return plan.phase === "AwaitingReview";
}

/** Story: Review a private home-help plan with a fixed roster / Closure and expiry end authority for this plan (spec/boundedHelp.md) @throws {never} */
//@ pure
export function sometimesHomeHelpCanBeApproved(plan: HomeHelpPlan): boolean {
  return plan.phase === "Approved";
}

function adapter_field_boundedHelp(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: HomeHelpPlan, event: Event): boolean {
  if (event.type === "submitHomeHelp") return canSubmitHomeHelp(current, event.draftAllowed, event.expiresAt);
  if (event.type === "setHomeHelpRoster") return canSetHomeHelpRoster(current, event.now, event.revision, event.rosterKey, event.rosterAllowed);
  if (event.type === "reviseHomeHelp") return canReviseHomeHelp(current, event.now, event.revision, event.draftAllowed, event.expiresAt);
  if (event.type === "approveHomeHelp") return canApproveHomeHelp(current, event.now, event.revision, event.rosterKey, event.reviewerAuthorized, event.rosterAllowed);
  if (event.type === "closeHomeHelp") return canCloseHomeHelp(current, event.now, event.revision, event.authorized);
  if (event.type === "expireHomeHelp") return canExpireHomeHelp(current, event.now);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: HomeHelpPlan, event: Event): HomeHelpPlan {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "submitHomeHelp") return canSubmitHomeHelp(current, event.draftAllowed, event.expiresAt) ? submitHomeHelp(current, event.draftAllowed, event.expiresAt) : current;
  if (event.type === "setHomeHelpRoster") return canSetHomeHelpRoster(current, event.now, event.revision, event.rosterKey, event.rosterAllowed) ? setHomeHelpRoster(current, event.now, event.revision, event.rosterKey, event.rosterAllowed) : current;
  if (event.type === "reviseHomeHelp") return canReviseHomeHelp(current, event.now, event.revision, event.draftAllowed, event.expiresAt) ? reviseHomeHelp(current, event.now, event.revision, event.draftAllowed, event.expiresAt) : current;
  if (event.type === "approveHomeHelp") return canApproveHomeHelp(current, event.now, event.revision, event.rosterKey, event.reviewerAuthorized, event.rosterAllowed) ? approveHomeHelp(current, event.now, event.revision, event.rosterKey, event.reviewerAuthorized, event.rosterAllowed) : current;
  if (event.type === "closeHomeHelp") return canCloseHomeHelp(current, event.now, event.revision, event.authorized) ? closeHomeHelp(current, event.now, event.revision, event.authorized) : current;
  if (event.type === "expireHomeHelp") return canExpireHomeHelp(current, event.now) ? expireHomeHelp(current, event.now) : current;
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
    if (type === "submitHomeHelp") { const r0 = Object.hasOwn(raw, "draftAllowed") ? raw["draftAllowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "expiresAt") ? raw["expiresAt"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "submitHomeHelp", draftAllowed: p0, expiresAt: p1 }; }
    if (type === "setHomeHelpRoster") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "rosterKey") ? raw["rosterKey"] : undefined; const p2 = typeof r2 === "string" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "rosterAllowed") ? raw["rosterAllowed"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "setHomeHelpRoster", now: p0, revision: p1, rosterKey: p2, rosterAllowed: p3 }; }
    if (type === "reviseHomeHelp") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "draftAllowed") ? raw["draftAllowed"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "expiresAt") ? raw["expiresAt"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; return { type: "reviseHomeHelp", now: p0, revision: p1, draftAllowed: p2, expiresAt: p3 }; }
    if (type === "approveHomeHelp") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "rosterKey") ? raw["rosterKey"] : undefined; const p2 = typeof r2 === "string" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "reviewerAuthorized") ? raw["reviewerAuthorized"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "rosterAllowed") ? raw["rosterAllowed"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "approveHomeHelp", now: p0, revision: p1, rosterKey: p2, reviewerAuthorized: p3, rosterAllowed: p4 }; }
    if (type === "closeHomeHelp") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "authorized") ? raw["authorized"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "closeHomeHelp", now: p0, revision: p1, authorized: p2 }; }
    if (type === "expireHomeHelp") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "expireHomeHelp", now: p0 }; }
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
export function parseState(x: unknown): HomeHelpPlan | undefined {
  try {
    const parse_HomeHelpPlan = (v: unknown): HomeHelpPlan | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_boundedHelp(o0, "phase"); const f0_v0 = (f0_r0 === "NotSubmitted" || f0_r0 === "AwaitingHelpers" || f0_r0 === "AwaitingReview" || f0_r0 === "Approved" || f0_r0 === "Closed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_boundedHelp(o0, "revision"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_boundedHelp(o0, "expiresAt"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_boundedHelp(o0, "rosterKey"); const f0_v3 = typeof f0_r3 === "string" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, revision: f0_v1, expiresAt: f0_v2, rosterKey: f0_v3 }; };
    const parsed: HomeHelpPlan | undefined = parse_HomeHelpPlan(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): HomeHelpPlan {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_boundedHelp(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
