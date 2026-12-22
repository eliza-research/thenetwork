// GENERATED from spec/consoleMemberView.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) */
export interface DetailGate { lastTicket: number; closedThrough: number }
/** Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message (spec/consoleMemberView.md) */
export type ConsoleDeliveryGuard = "DeliveryGuardUnrecorded" | "DeliveryGuardBlocked" | "DeliveryGuardReleased" | "DeliveryGuardChecked";
/** Story: Open Love photos for a verified adult / Photo access requires the current member and staff permission (spec/consoleMemberView.md) */
export type StaffPhotoView = "HidePhotos" | "ShowPhotoForm" | "ShowGallery";

/** One variant per transition in the spec. */
export type Event =
  | { type: "beginDetail" }
  | { type: "cancelDetails" }
  | { type: "finishDetail"; readTicket: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/consoleMemberView.md","transitions":{"beginDetail":"Story: Read details for the current subject / Only an outstanding read in the current view can publish","cancelDetails":"Story: Read details for the current subject / Only an outstanding read in the current view can publish","finishDetail":"Story: Read details for the current subject / Only an outstanding read in the current view can publish"},"guards":{"finishDetail":"Story: Read details for the current subject / Only an outstanding read in the current view can publish"},"schemas":{"DetailGate":"Story: Read details for the current subject / Only an outstanding read in the current view can publish","ConsoleDeliveryGuard":"Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message","StaffPhotoView":"Story: Open Love photos for a verified adult / Photo access requires the current member and staff permission"}};

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) */
export const initial: DetailGate = { lastTicket: 0, closedThrough: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: DetailGate): boolean {
  return alwaysTicketBounds(current);
}

/** Story: Record a staff age check / Record a result only on the current member and version (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function staffAgeCheckOffered(realMode: boolean, teenApp: boolean, canVerify: boolean, canAct: boolean, joined: boolean): boolean {
  return realMode && teenApp && canVerify && canAct && joined;
}

/** Story: Record a staff age check / Record a result only on the current member and version (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function staffAgeCheckCurrent(expectedVersion: string, currentVersion: string): boolean {
  return expectedVersion === currentVersion;
}

/** Story: Record a staff age check / Record a result only on the current member and version (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawStaffAgeCheckRequiresAuthority(realMode: boolean, teenApp: boolean, canAct: boolean, joined: boolean): boolean {
  //@ ensures \result === true
  return !staffAgeCheckOffered(realMode, teenApp, false, canAct, joined);
}

/** Story: Record a staff age check / Record a result only on the current member and version (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawStaffAgeCheckCannotReplaceNewer(expectedVersion: string, currentVersion: string): boolean {
  //@ ensures \result === true
  return !(expectedVersion !== currentVersion) || !staffAgeCheckCurrent(expectedVersion, currentVersion);
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function beginDetail(gate: DetailGate): DetailGate {
  //@ ensures (inv(gate)) ==> alwaysTicketBounds(\result)
  //@ ensures (inv(gate)) ==> stepDetailBoundaryNeverFalls(gate, \result)
  return { ...gate, lastTicket: exact_consoleMemberView(gate.lastTicket + 1) };
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function cancelDetails(gate: DetailGate): DetailGate {
  //@ ensures (inv(gate)) ==> alwaysTicketBounds(\result)
  //@ ensures (inv(gate)) ==> stepDetailBoundaryNeverFalls(gate, \result)
  return { ...gate, closedThrough: gate.lastTicket };
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function canFinishDetail(gate: DetailGate, readTicket: number): boolean {
  return readTicket > gate.closedThrough && readTicket <= gate.lastTicket;
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function finishDetail(gate: DetailGate, readTicket: number): DetailGate {
  //@ ensures (inv(gate) && canFinishDetail(gate, readTicket)) ==> alwaysTicketBounds(\result)
  //@ ensures (inv(gate) && canFinishDetail(gate, readTicket)) ==> stepDetailBoundaryNeverFalls(gate, \result)
  return { ...gate, closedThrough: readTicket };
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function alwaysTicketBounds(gate: DetailGate): boolean {
  return gate.closedThrough >= 0 && gate.closedThrough <= gate.lastTicket;
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function stepDetailBoundaryNeverFalls(before: DetailGate, after: DetailGate): boolean {
  return after.closedThrough >= before.closedThrough;
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function sometimesADetailFinishes(gate: DetailGate): boolean {
  return gate.lastTicket > 0 && gate.closedThrough === gate.lastTicket;
}

/** Story: Read details for the current subject / Only an outstanding read in the current view can publish (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function sometimesADetailWaits(gate: DetailGate): boolean {
  return gate.closedThrough < gate.lastTicket;
}

/** Story: Read details for the current subject / Serving revealed details requires current staff authority (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function staffRevealMayDisclose(sameView: boolean, safetyAllowed: boolean, signInCurrent: boolean, grantTimeLeftMs: number): boolean {
  return sameView && safetyAllowed && signInCurrent && grantTimeLeftMs > 0;
}

/** Story: Read details for the current subject / Serving revealed details requires current staff authority (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawStaffRevealNeedsCurrentSafety(sameView: boolean, signInCurrent: boolean, grantTimeLeftMs: number): boolean {
  //@ ensures \result === true
  return !staffRevealMayDisclose(sameView, false, signInCurrent, grantTimeLeftMs);
}

/** Story: Read details for the current subject / Revealed details require a fresh audit write (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function staffReadMayDedupe(successfulDetailRead: boolean, revealed: boolean): boolean {
  return successfulDetailRead && !revealed;
}

/** Story: Read details for the current subject / Revealed details require a fresh audit write (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawRevealedReadCannotDedupe(successfulDetailRead: boolean): boolean {
  //@ ensures \result === true
  return !staffReadMayDedupe(successfulDetailRead, true);
}

/** Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function consoleDeliveryEvidenceAllowed(sameApp: boolean, sameMember: boolean, sameMessage: boolean, memberOutbound: boolean): boolean {
  return sameApp && sameMember && sameMessage && memberOutbound;
}

/** Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function consoleDeliveryGuard(exactEvidence: boolean, leakStopped: boolean, staffReleased: boolean, attempted: boolean): ConsoleDeliveryGuard {
  return !exactEvidence ? "DeliveryGuardUnrecorded" : (leakStopped ? "DeliveryGuardBlocked" : (staffReleased ? "DeliveryGuardReleased" : (attempted ? "DeliveryGuardChecked" : "DeliveryGuardUnrecorded")));
}

/** Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function consolePreparedBodyWithheld(guardResult: ConsoleDeliveryGuard, storedLeakStop: boolean): boolean {
  return guardResult === "DeliveryGuardBlocked" || storedLeakStop;
}

/** Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawUnmatchedDeliveryShowsNoLeakCheck(leakStopped: boolean, staffReleased: boolean, attempted: boolean): boolean {
  //@ ensures \result === true
  return consoleDeliveryGuard(false, leakStopped, staffReleased, attempted) === "DeliveryGuardUnrecorded";
}

/** Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawUnattemptedDeliveryCannotShowChecked(exactEvidence: boolean, leakStopped: boolean, staffReleased: boolean): boolean {
  //@ ensures \result === true
  return consoleDeliveryGuard(exactEvidence, leakStopped, staffReleased, false) !== "DeliveryGuardChecked";
}

/** Story: Read details for the current subject / The timeline shows recorded delivery and leak evidence for the exact message (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawRecordedLeakStopWithholdsPreparedBody(guardResult: ConsoleDeliveryGuard): boolean {
  //@ ensures \result === true
  return consolePreparedBodyWithheld(guardResult, true);
}

/** Story: Read details for the current subject / A booked plan shows only receipts for its current notice (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function consoleBookingReceiptCurrent(exactBooking: boolean, recipientOnRoster: boolean, delivered: boolean, receivedAt: number, asOf: number): boolean {
  return exactBooking && recipientOnRoster && delivered && receivedAt >= 0 && receivedAt <= asOf;
}

/** Story: Read details for the current subject / A booked plan shows only receipts for its current notice (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawUnreceivedBookingHasNoClock(exactBooking: boolean, recipientOnRoster: boolean, receivedAt: number, asOf: number): boolean {
  //@ ensures \result === true
  return !consoleBookingReceiptCurrent(exactBooking, recipientOnRoster, false, receivedAt, asOf);
}

/** Story: Open Love photos for a verified adult / Photo access requires the current member and staff permission (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function staffPhotoAllowed(rulePermitsRead: boolean, canSafety: boolean, liveAdult: boolean): boolean {
  return rulePermitsRead && canSafety && liveAdult;
}

/** Story: Open Love photos for a verified adult / Photo access requires the current member and staff permission (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function staffPhotoView(allowedRead: boolean, loaded: boolean): StaffPhotoView {
  return !allowedRead ? "HidePhotos" : (loaded ? "ShowGallery" : "ShowPhotoForm");
}

/** Story: Open Love photos for a verified adult / Photo access requires the current member and staff permission (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function staffPhotoReasonReady(lengthOfReason: number): boolean {
  return lengthOfReason >= 5;
}

/** Story: Open Love photos for a verified adult / Photo access requires the current member and staff permission (spec/consoleMemberView.md) @throws {never} */
//@ pure
export function lawGalleryNeedsPermission(allowedRead: boolean, loaded: boolean): boolean {
  //@ ensures \result === true
  return !(staffPhotoView(allowedRead, loaded) === "ShowGallery") || (allowedRead && loaded);
}

function adapter_field_consoleMemberView(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: DetailGate, event: Event): boolean {
  if (event.type === "beginDetail") return true;
  if (event.type === "cancelDetails") return true;
  if (event.type === "finishDetail") return canFinishDetail(current, event.readTicket);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: DetailGate, event: Event): DetailGate {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "beginDetail") return beginDetail(current);
  if (event.type === "cancelDetails") return cancelDetails(current);
  if (event.type === "finishDetail") return canFinishDetail(current, event.readTicket) ? finishDetail(current, event.readTicket) : current;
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
    if (type === "beginDetail") return { type: "beginDetail" };
    if (type === "cancelDetails") return { type: "cancelDetails" };
    if (type === "finishDetail") { const r0 = Object.hasOwn(raw, "readTicket") ? raw["readTicket"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "finishDetail", readTicket: p0 }; }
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
export function parseState(x: unknown): DetailGate | undefined {
  try {
    const parse_DetailGate = (v: unknown): DetailGate | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_consoleMemberView(o0, "lastTicket"); const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_consoleMemberView(o0, "closedThrough"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; return { lastTicket: f0_v0, closedThrough: f0_v1 }; };
    const parsed: DetailGate | undefined = parse_DetailGate(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): DetailGate {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_consoleMemberView(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
