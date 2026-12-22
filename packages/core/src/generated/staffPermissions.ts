// GENERATED from spec/staffPermissions.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Work within my assigned staff role / A grant applies only to its app and mode (spec/staffPermissions.md) */
export interface StaffGrant { app: string; role: string }
/** Story: Work within my assigned staff role / App admission requires an applicable role and the requested capability (spec/staffPermissions.md) */
export type Admission = "AdmitRoute" | "NoAppRole" | "NeedsRole" | "ModeChanged";
/** Story: Work within my assigned staff role / App admission requires an applicable role and the requested capability (spec/staffPermissions.md) */
export interface RouteFacts { appRoute: boolean; roleRestricted: boolean; mutating: boolean; hasModeHeader: boolean; matchesMode: boolean }
/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) */
export type AdmissionPhase = "RouteUnchecked" | "RouteAdmitted" | "RouteRefused" | "RouteRunning";
/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) */
export interface RouteCheck { phase: AdmissionPhase; decision: Admission }
/** Story: See only the detail my role permits / The analyst view shows counts and shapes rather than people (spec/staffPermissions.md) */
export type MemberAccess = "AnyMember" | "OpenReviewMember" | "MemberRefused";
/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) */
export type StaffStep = "ReadPostings" | "SavePosting" | "ClosePosting" | "VerifyEmployer" | "ReadHomeHelp" | "DecideHomeHelp" | "ReadMemberInvitations" | "DecideMemberInvitation" | "SeedInvitations" | "VerifyMember" | "InviteMember" | "ReadAgentSignals" | "DecideAgentSignal" | "OpenPrivacyRequest" | "ConfirmPrivacyRequest" | "ReplayPrivacy" | "ReadHeldRelay" | "DecideHeldRelay" | "ResolveInboundTurn" | "ReadTurnWatch" | "DecideReviewItem" | "DecideSafetyCase" | "ReadJudgedReviews" | "StopApprovedReview" | "ReadVenues" | "UpdateVenueStatus" | "ReadExternalEvents" | "ReviewExternalEvent" | "ReadMatchmakers" | "UpdateMatchmakerStatus" | "ReadCityOps";
/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) */
export type StepActor = "NamedReviewer" | "SharedToken";

/** One variant per transition in the spec. */
export type Event =
  | { type: "authorizeRoute"; routeFacts: RouteFacts; roles: string[]; requiredRoles: string[] }
  | { type: "enterHandler" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/staffPermissions.md","transitions":{"authorizeRoute":"Story: Work within my assigned staff role / Only an admitted route can reach its handler","enterHandler":"Story: Work within my assigned staff role / Only an admitted route can reach its handler"},"guards":{"authorizeRoute":"Story: Work within my assigned staff role / Only an admitted route can reach its handler","enterHandler":"Story: Work within my assigned staff role / Only an admitted route can reach its handler"},"schemas":{"StaffGrant":"Story: Work within my assigned staff role / A grant applies only to its app and mode","Admission":"Story: Work within my assigned staff role / App admission requires an applicable role and the requested capability","RouteFacts":"Story: Work within my assigned staff role / App admission requires an applicable role and the requested capability","AdmissionPhase":"Story: Work within my assigned staff role / Only an admitted route can reach its handler","RouteCheck":"Story: Work within my assigned staff role / Only an admitted route can reach its handler","MemberAccess":"Story: See only the detail my role permits / The analyst view shows counts and shapes rather than people","StaffStep":"Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs","StepActor":"Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person"}};

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) */
export const initial: RouteCheck = { phase: "RouteUnchecked", decision: "NoAppRole" };
/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) */
export const appRead: RouteFacts = { appRoute: true, roleRestricted: false, mutating: false, hasModeHeader: false, matchesMode: true };
/** Story: See only the detail my role permits / The server grants a reveal for 5, 10 or 15 minutes only (spec/staffPermissions.md) */
export const staffRevealMinuteChoices: number[] = [5, 10, 15];

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: RouteCheck): boolean {
  return alwaysRunningRouteWasAdmitted(current);
}

/** Story: Work within my assigned staff role / A grant applies only to its app and mode (spec/staffPermissions.md) @throws {never} */
//@ pure
export function scopedGrants(grants: StaffGrant[], appName: string, realMode: boolean): StaffGrant[] {
  return grants.filter((g: StaffGrant) => (g.app === "*" || g.app === appName) && g.role !== "cross_app_safety" && (!realMode || g.role !== "engineer"));
}

/** Story: Work within my assigned staff role / A grant applies only to its app and mode (spec/staffPermissions.md) @throws {never} */
//@ pure
export function globalGrants(grants: StaffGrant[]): StaffGrant[] {
  return grants.filter((g: StaffGrant) => g.app === "*");
}

/** Story: Work within my assigned staff role / App admission requires an applicable role and the requested capability (spec/staffPermissions.md) @throws {never} */
//@ pure
export function allowedByRole(roles: string[], requiredRoles: string[]): boolean {
  return roles.includes("admin") || requiredRoles.some((r: string) => roles.includes(r));
}

/** Story: Work within my assigned staff role / App admission requires an applicable role and the requested capability (spec/staffPermissions.md) @throws {never} */
//@ pure
export function mayOpenCrossApp(globalRoles: string[]): boolean {
  return allowedByRole(globalRoles, (["cross_app_safety"] as string[]));
}

/** Story: Work within my assigned staff role / App admission requires an applicable role and the requested capability (spec/staffPermissions.md) @throws {never} */
//@ pure
export function routeAdmission(routeFacts: RouteFacts, roles: string[], requiredRoles: string[]): Admission {
  return routeFacts.appRoute && roles.length === 0 ? "NoAppRole" : (routeFacts.roleRestricted && !allowedByRole(roles, requiredRoles) ? "NeedsRole" : (routeFacts.appRoute && routeFacts.mutating && routeFacts.hasModeHeader && !routeFacts.matchesMode ? "ModeChanged" : "AdmitRoute"));
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function canAuthorizeRoute(check: RouteCheck): boolean {
  return check.phase === "RouteUnchecked";
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function authorizeRoute(check: RouteCheck, routeFacts: RouteFacts, roles: string[], requiredRoles: string[]): RouteCheck {
  //@ ensures (inv(check) && canAuthorizeRoute(check)) ==> alwaysRunningRouteWasAdmitted(\result)
  //@ ensures (inv(check) && canAuthorizeRoute(check)) ==> stepRefusedRouteStaysClosed(check, \result)
  const local_0: Admission = routeAdmission(routeFacts, roles, requiredRoles);
  return { phase: local_0 === "AdmitRoute" ? "RouteAdmitted" : "RouteRefused", decision: local_0 };
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function canEnterHandler(check: RouteCheck): boolean {
  return check.phase === "RouteAdmitted";
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function enterHandler(check: RouteCheck): RouteCheck {
  //@ ensures (inv(check) && canEnterHandler(check)) ==> alwaysRunningRouteWasAdmitted(\result)
  //@ ensures (inv(check) && canEnterHandler(check)) ==> stepRefusedRouteStaysClosed(check, \result)
  return { ...check, phase: "RouteRunning" };
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function alwaysRunningRouteWasAdmitted(check: RouteCheck): boolean {
  return !(check.phase === "RouteAdmitted" || check.phase === "RouteRunning") || check.decision === "AdmitRoute";
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function stepRefusedRouteStaysClosed(before: RouteCheck, after: RouteCheck): boolean {
  return !(before.phase === "RouteRefused") || after.phase === "RouteRefused";
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function sometimesHandlerRuns(check: RouteCheck): boolean {
  return check.phase === "RouteRunning";
}

/** Story: Work within my assigned staff role / Only an admitted route can reach its handler (spec/staffPermissions.md) @throws {never} */
//@ pure
export function sometimesRouteIsRefused(check: RouteCheck): boolean {
  return check.phase === "RouteRefused";
}

/** Story: See only the detail my role permits / The analyst view shows counts and shapes rather than people (spec/staffPermissions.md) @throws {never} */
//@ pure
export function fullStaffView(roles: string[]): boolean {
  return allowedByRole(roles, (["reviewer", "safety", "engineer"] as string[]));
}

/** Story: See only the detail my role permits / The analyst view shows counts and shapes rather than people (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffMemberAccess(roles: string[], realMode: boolean): MemberAccess {
  return allowedByRole(roles, (["safety"] as string[])) || (!realMode && roles.includes("engineer")) ? "AnyMember" : (roles.includes("reviewer") ? "OpenReviewMember" : "MemberRefused");
}

/** Story: See only the detail my role permits / The server grants a reveal for 5, 10 or 15 minutes only (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffRevealMinutesAccepted(revealMinutes: number): boolean {
  return staffRevealMinuteChoices.includes(revealMinutes);
}

/** Story: See only the detail my role permits / The server grants a reveal for 5, 10 or 15 minutes only (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawAcceptedRevealEndsWithinFifteenMinutes(revealMinutes: number): boolean {
  //@ ensures \result === true
  return !staffRevealMinutesAccepted(revealMinutes) || (revealMinutes >= 5 && revealMinutes <= 15);
}

/** Story: See only the detail my role permits / The server grants a reveal for 5, 10 or 15 minutes only (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawRevealRefusesOneMinute(revealMinutes: number): boolean {
  //@ ensures \result === true
  return !(revealMinutes < 5) || !staffRevealMinutesAccepted(revealMinutes);
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffStepRoles(staffStep: StaffStep): string[] {
  return staffStep === "ReadPostings" ? (["reviewer"] as string[]) : staffStep === "SavePosting" ? (["admin"] as string[]) : staffStep === "ClosePosting" ? (["admin"] as string[]) : staffStep === "VerifyEmployer" ? (["admin"] as string[]) : staffStep === "ReadHomeHelp" ? (["safety"] as string[]) : staffStep === "DecideHomeHelp" ? (["safety"] as string[]) : staffStep === "ReadMemberInvitations" ? (["reviewer", "safety"] as string[]) : staffStep === "DecideMemberInvitation" ? (["reviewer", "safety"] as string[]) : staffStep === "SeedInvitations" ? (["admin"] as string[]) : staffStep === "VerifyMember" ? (["safety"] as string[]) : staffStep === "InviteMember" ? (["admin"] as string[]) : staffStep === "ReadAgentSignals" ? (["reviewer", "safety"] as string[]) : staffStep === "DecideAgentSignal" ? (["safety"] as string[]) : staffStep === "OpenPrivacyRequest" ? (["admin"] as string[]) : staffStep === "ConfirmPrivacyRequest" ? (["admin"] as string[]) : staffStep === "ReplayPrivacy" ? (["admin"] as string[]) : staffStep === "ReadHeldRelay" ? (["safety"] as string[]) : staffStep === "DecideHeldRelay" ? (["safety"] as string[]) : staffStep === "ResolveInboundTurn" ? (["admin"] as string[]) : staffStep === "ReadTurnWatch" ? (["admin"] as string[]) : staffStep === "DecideReviewItem" ? (["reviewer"] as string[]) : staffStep === "DecideSafetyCase" ? (["safety"] as string[]) : staffStep === "ReadJudgedReviews" ? (["reviewer", "safety"] as string[]) : staffStep === "StopApprovedReview" ? (["reviewer", "safety"] as string[]) : staffStep === "ReadVenues" ? (["safety"] as string[]) : staffStep === "UpdateVenueStatus" ? (["safety"] as string[]) : staffStep === "ReadExternalEvents" ? (["reviewer"] as string[]) : staffStep === "ReviewExternalEvent" ? (["reviewer"] as string[]) : staffStep === "ReadMatchmakers" ? (["safety"] as string[]) : staffStep === "UpdateMatchmakerStatus" ? (["safety"] as string[]) : (["admin"] as string[]);
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffStepEveryApp(staffStep: StaffStep): boolean {
  return staffStep === "OpenPrivacyRequest" ? true : staffStep === "ConfirmPrivacyRequest" ? true : staffStep === "ReplayPrivacy" ? true : staffStep === "ResolveInboundTurn" ? true : staffStep === "ReadTurnWatch" ? true : staffStep === "ReadCityOps" ? true : false;
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffStepOffered(staffStep: StaffStep, appName: string): boolean {
  return staffStep === "ReadPostings" ? appName === "career" : staffStep === "SavePosting" ? appName === "career" : staffStep === "ClosePosting" ? appName === "career" : staffStep === "VerifyEmployer" ? appName === "career" : staffStep === "ReadMatchmakers" ? appName !== "career" : staffStep === "UpdateMatchmakerStatus" ? appName !== "career" : true;
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffStepAdmitted(staffStep: StaffStep, appName: string, appRoles: string[], globalRoles: string[]): boolean {
  return staffStepOffered(staffStep, appName) && allowedByRole(staffStepEveryApp(staffStep) ? globalRoles : appRoles, staffStepRoles(staffStep));
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawEveryAppStepNeedsGlobalAdmin(staffStep: StaffStep, appName: string, appRoles: string[], globalRoles: string[]): boolean {
  //@ ensures \result === true
  return !(staffStepEveryApp(staffStep) && staffStepAdmitted(staffStep, appName, appRoles, globalRoles)) || globalRoles.includes("admin");
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawStepWithoutAppRoleRefused(staffStep: StaffStep, appName: string, globalRoles: string[]): boolean {
  //@ ensures \result === true
  return !(!staffStepEveryApp(staffStep)) || !staffStepAdmitted(staffStep, appName, ([] as string[]), globalRoles);
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawEmployerVerificationOnlyOnCareer(appName: string, appRoles: string[], globalRoles: string[]): boolean {
  //@ ensures \result === true
  return !staffStepAdmitted("VerifyEmployer", appName, appRoles, globalRoles) || appName === "career";
}

/** Story: Take a gate or safety step in the console as myself / Each console staff step needs the role that its staff route needs (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawMatchmakerStepsRefusedOnCareer(appRoles: string[], globalRoles: string[]): boolean {
  //@ ensures \result === true
  return !staffStepAdmitted("ReadMatchmakers", "career", appRoles, globalRoles) && !staffStepAdmitted("UpdateMatchmakerStatus", "career", appRoles, globalRoles);
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffStepNeedsPerson(staffStep: StaffStep): boolean {
  return staffStep === "DecideReviewItem" ? false : staffStep === "StopApprovedReview" ? false : staffStep === "ReadJudgedReviews" ? false : true;
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function staffStepActorAccepted(consoleConfigured: boolean, staffStep: StaffStep, actor: StepActor): boolean {
  return actor === "NamedReviewer" || !consoleConfigured || !staffStepNeedsPerson(staffStep);
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawConsoleServiceRefusesSharedToken(consoleConfigured: boolean, staffStep: StaffStep): boolean {
  //@ ensures \result === true
  return !(consoleConfigured && staffStepNeedsPerson(staffStep)) || !staffStepActorAccepted(consoleConfigured, staffStep, "SharedToken");
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawOnlyReviewDeskStepsTakeSharedToken(staffStep: StaffStep): boolean {
  //@ ensures \result === true
  return !staffStepActorAccepted(true, staffStep, "SharedToken") || (staffStep === "DecideReviewItem" || staffStep === "StopApprovedReview" || staffStep === "ReadJudgedReviews");
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawSafetyCaseNeedsPerson(consoleConfigured: boolean): boolean {
  //@ ensures \result === true
  return !consoleConfigured || !staffStepActorAccepted(consoleConfigured, "DecideSafetyCase", "SharedToken");
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawNamedReviewerAlwaysAccepted(consoleConfigured: boolean, staffStep: StaffStep): boolean {
  //@ ensures \result === true
  return staffStepActorAccepted(consoleConfigured, staffStep, "NamedReviewer");
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawConsoleTokenOnlyTightens(staffStep: StaffStep, actor: StepActor): boolean {
  //@ ensures \result === true
  return !staffStepActorAccepted(true, staffStep, actor) || staffStepActorAccepted(false, staffStep, actor);
}

/** Story: Take a gate or safety step in the console as myself / The staff API takes a step that needs a person only from a named person (spec/staffPermissions.md) @throws {never} */
//@ pure
export function lawConsoleTokenDecidesOnlyForSharedToken(consoleConfigured: boolean, staffStep: StaffStep, actor: StepActor): boolean {
  //@ ensures \result === true
  return !(staffStepActorAccepted(consoleConfigured, staffStep, actor) !== staffStepActorAccepted(!consoleConfigured, staffStep, actor)) || actor === "SharedToken";
}

function adapter_field_staffPermissions(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: RouteCheck, event: Event): boolean {
  if (event.type === "authorizeRoute") return canAuthorizeRoute(current);
  if (event.type === "enterHandler") return canEnterHandler(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: RouteCheck, event: Event): RouteCheck {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "authorizeRoute") return canAuthorizeRoute(current) ? authorizeRoute(current, event.routeFacts, event.roles, event.requiredRoles) : current;
  if (event.type === "enterHandler") return canEnterHandler(current) ? enterHandler(current) : current;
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
    const parse_RouteFacts = (v: unknown): RouteFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "appRoute") ? o0["appRoute"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "roleRestricted") ? o0["roleRestricted"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "mutating") ? o0["mutating"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "hasModeHeader") ? o0["hasModeHeader"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "matchesMode") ? o0["matchesMode"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { appRoute: f0_v0, roleRestricted: f0_v1, mutating: f0_v2, hasModeHeader: f0_v3, matchesMode: f0_v4 }; };
    if (type === "authorizeRoute") { const r0 = Object.hasOwn(raw, "routeFacts") ? raw["routeFacts"] : undefined; const p0 = parse_RouteFacts(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "roles") ? raw["roles"] : undefined; const p1 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r1); if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "requiredRoles") ? raw["requiredRoles"] : undefined; const p2 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r2); if (p2 === undefined) return undefined; return { type: "authorizeRoute", routeFacts: p0, roles: p1, requiredRoles: p2 }; }
    if (type === "enterHandler") return { type: "enterHandler" };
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
export function parseState(x: unknown): RouteCheck | undefined {
  try {
    const parse_RouteCheck = (v: unknown): RouteCheck | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_staffPermissions(o0, "phase"); const f0_v0 = (f0_r0 === "RouteUnchecked" || f0_r0 === "RouteAdmitted" || f0_r0 === "RouteRefused" || f0_r0 === "RouteRunning") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_staffPermissions(o0, "decision"); const f0_v1 = (f0_r1 === "AdmitRoute" || f0_r1 === "NoAppRole" || f0_r1 === "NeedsRole" || f0_r1 === "ModeChanged") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, decision: f0_v1 }; };
    const parsed: RouteCheck | undefined = parse_RouteCheck(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): RouteCheck {
  //@ ensures inv(\result)
  return initial;
}
