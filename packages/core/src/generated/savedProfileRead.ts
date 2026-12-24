// GENERATED from spec/savedProfileRead.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Read my saved profile / An ordinary turn starts without a profile read (spec/savedProfileRead.md) */
export type ReadIntent = "OrdinaryTurn" | "OwnRead" | "NamedRead" | "UnclearRead" | "OtherProfile";
/** Story: Read my saved profile / An ordinary turn starts without a profile read (spec/savedProfileRead.md) */
export type ReadPhase = "Unclassified" | "AwaitingAuthority" | "UseConversation" | "StaySilent" | "AskWhichApp" | "RefuseOtherProfile" | "DifferentAppLine" | "ShowOwnProfile";
/** Story: Read my saved profile / An ordinary turn starts without a profile read (spec/savedProfileRead.md) */
export interface ReadFacts { readForm: boolean; namesProfile: boolean; asksChange: boolean; ownSubject: boolean; endsWithProfile: boolean; hasAppName: boolean; appKnown: boolean }
/** Story: Read my saved profile / An ordinary turn starts without a profile read (spec/savedProfileRead.md) */
export interface ProfileRead { phase: ReadPhase; intent: ReadIntent; sameMember: boolean; optedOut: boolean; requestedAppMatches: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "classifyRead"; facts: ReadFacts }
  | { type: "resolveRead"; sameMember: boolean; optedOut: boolean; requestedAppMatches: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/savedProfileRead.md","transitions":{"classifyRead":"Story: Read my saved profile / Only explicit read requests enter the read path","resolveRead":"Story: Read my saved profile / Current membership and consent authorize a reply"},"guards":{"classifyRead":"Story: Read my saved profile / Only explicit read requests enter the read path","resolveRead":"Story: Read my saved profile / Current membership and consent authorize a reply"},"schemas":{"ReadIntent":"Story: Read my saved profile / An ordinary turn starts without a profile read","ReadPhase":"Story: Read my saved profile / An ordinary turn starts without a profile read","ReadFacts":"Story: Read my saved profile / An ordinary turn starts without a profile read","ProfileRead":"Story: Read my saved profile / An ordinary turn starts without a profile read"}};

/** Story: Read my saved profile / An ordinary turn starts without a profile read (spec/savedProfileRead.md) */
export const initial: ProfileRead = { phase: "Unclassified", intent: "OrdinaryTurn", sameMember: false, optedOut: false, requestedAppMatches: false };
/** Story: Read my saved profile / Simulation covers the distinct read forms (spec/savedProfileRead.md) */
export const ownProfileFacts: ReadFacts = { readForm: true, namesProfile: true, asksChange: false, ownSubject: true, endsWithProfile: true, hasAppName: false, appKnown: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ProfileRead): boolean {
  return alwaysOnlyOwnProfileShown(current) && alwaysNoReadReplyWithoutAuthority(current);
}

/** Story: Read my saved profile / Only explicit read requests enter the read path (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function readIntent(facts: ReadFacts): ReadIntent {
  return !facts.readForm || !facts.namesProfile || facts.asksChange ? "OrdinaryTurn" : (!facts.ownSubject ? "OtherProfile" : (!facts.endsWithProfile ? "UnclearRead" : (!facts.hasAppName ? "OwnRead" : (facts.appKnown ? "NamedRead" : "UnclearRead"))));
}

/** Story: Read my saved profile / Only explicit read requests enter the read path (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function canClassifyRead(request: ProfileRead): boolean {
  return request.phase === "Unclassified";
}

/** Story: Read my saved profile / Only explicit read requests enter the read path (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function classifyRead(request: ProfileRead, facts: ReadFacts): ProfileRead {
  //@ ensures (inv(request) && canClassifyRead(request)) ==> alwaysOnlyOwnProfileShown(\result)
  //@ ensures (inv(request) && canClassifyRead(request)) ==> alwaysNoReadReplyWithoutAuthority(\result)
  const local_0: ReadIntent = readIntent(facts);
  return { ...request, intent: local_0, phase: local_0 === "OrdinaryTurn" ? "UseConversation" : "AwaitingAuthority" };
}

/** Story: Read my saved profile / Only explicit read requests enter the read path (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function lawAChangeIsAnOrdinaryTurn(facts: ReadFacts): boolean {
  //@ ensures \result === true
  return !facts.asksChange || readIntent(facts) === "OrdinaryTurn";
}

/** Story: Read my saved profile / Current membership and consent authorize a reply (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function canResolveRead(request: ProfileRead): boolean {
  return request.phase === "AwaitingAuthority";
}

/** Story: Read my saved profile / Current membership and consent authorize a reply (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function resolveRead(request: ProfileRead, sameMember: boolean, optedOut: boolean, requestedAppMatches: boolean): ProfileRead {
  //@ ensures (inv(request) && canResolveRead(request)) ==> alwaysOnlyOwnProfileShown(\result)
  //@ ensures (inv(request) && canResolveRead(request)) ==> alwaysNoReadReplyWithoutAuthority(\result)
  const local_1: ReadPhase = !sameMember || optedOut ? "StaySilent" : (request.intent === "OtherProfile" ? "RefuseOtherProfile" : (request.intent === "UnclearRead" ? "AskWhichApp" : (request.intent === "OwnRead" ? "ShowOwnProfile" : (request.intent === "NamedRead" ? (requestedAppMatches ? "ShowOwnProfile" : "DifferentAppLine") : "StaySilent"))));
  return { ...request, phase: local_1, sameMember: sameMember, optedOut: optedOut, requestedAppMatches: requestedAppMatches };
}

/** Story: Read my saved profile / Only the sender's saved profile for the routed app is shown (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function alwaysOnlyOwnProfileShown(request: ProfileRead): boolean {
  return !(request.phase === "ShowOwnProfile") || (request.sameMember && !request.optedOut && (request.intent === "OwnRead" || (request.intent === "NamedRead" && request.requestedAppMatches)));
}

/** Story: Read my saved profile / Only the sender's saved profile for the routed app is shown (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function alwaysNoReadReplyWithoutAuthority(request: ProfileRead): boolean {
  return !(request.phase === "ShowOwnProfile" || request.phase === "AskWhichApp" || request.phase === "RefuseOtherProfile" || request.phase === "DifferentAppLine") || (request.sameMember && !request.optedOut);
}

/** Story: Read my saved profile / The read can complete, refuse, clarify or remain silent (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function sometimesShowsOwnProfile(request: ProfileRead): boolean {
  return request.phase === "ShowOwnProfile";
}

/** Story: Read my saved profile / The read can complete, refuse, clarify or remain silent (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function sometimesAsksWhichApp(request: ProfileRead): boolean {
  return request.phase === "AskWhichApp";
}

/** Story: Read my saved profile / The read can complete, refuse, clarify or remain silent (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function sometimesRefusesOtherProfile(request: ProfileRead): boolean {
  return request.phase === "RefuseOtherProfile";
}

/** Story: Read my saved profile / The read can complete, refuse, clarify or remain silent (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function sometimesIdentifiesDifferentLine(request: ProfileRead): boolean {
  return request.phase === "DifferentAppLine";
}

/** Story: Read my saved profile / The read can complete, refuse, clarify or remain silent (spec/savedProfileRead.md) @throws {never} */
//@ pure
export function sometimesStaysSilent(request: ProfileRead): boolean {
  return request.phase === "StaySilent";
}

function adapter_field_savedProfileRead(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ProfileRead, event: Event): boolean {
  if (event.type === "classifyRead") return canClassifyRead(current);
  if (event.type === "resolveRead") return canResolveRead(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ProfileRead, event: Event): ProfileRead {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "classifyRead") return canClassifyRead(current) ? classifyRead(current, event.facts) : current;
  if (event.type === "resolveRead") return canResolveRead(current) ? resolveRead(current, event.sameMember, event.optedOut, event.requestedAppMatches) : current;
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
    const parse_ReadFacts = (v: unknown): ReadFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "readForm") ? o0["readForm"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "namesProfile") ? o0["namesProfile"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "asksChange") ? o0["asksChange"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "ownSubject") ? o0["ownSubject"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "endsWithProfile") ? o0["endsWithProfile"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "hasAppName") ? o0["hasAppName"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "appKnown") ? o0["appKnown"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { readForm: f0_v0, namesProfile: f0_v1, asksChange: f0_v2, ownSubject: f0_v3, endsWithProfile: f0_v4, hasAppName: f0_v5, appKnown: f0_v6 }; };
    if (type === "classifyRead") { const r0 = Object.hasOwn(raw, "facts") ? raw["facts"] : undefined; const p0 = parse_ReadFacts(r0); if (p0 === undefined) return undefined; return { type: "classifyRead", facts: p0 }; }
    if (type === "resolveRead") { const r0 = Object.hasOwn(raw, "sameMember") ? raw["sameMember"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "optedOut") ? raw["optedOut"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "requestedAppMatches") ? raw["requestedAppMatches"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "resolveRead", sameMember: p0, optedOut: p1, requestedAppMatches: p2 }; }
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
export function parseState(x: unknown): ProfileRead | undefined {
  try {
    const parse_ProfileRead = (v: unknown): ProfileRead | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_savedProfileRead(o0, "phase"); const f0_v0 = (f0_r0 === "Unclassified" || f0_r0 === "AwaitingAuthority" || f0_r0 === "UseConversation" || f0_r0 === "StaySilent" || f0_r0 === "AskWhichApp" || f0_r0 === "RefuseOtherProfile" || f0_r0 === "DifferentAppLine" || f0_r0 === "ShowOwnProfile") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_savedProfileRead(o0, "intent"); const f0_v1 = (f0_r1 === "OrdinaryTurn" || f0_r1 === "OwnRead" || f0_r1 === "NamedRead" || f0_r1 === "UnclearRead" || f0_r1 === "OtherProfile") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_savedProfileRead(o0, "sameMember"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_savedProfileRead(o0, "optedOut"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_savedProfileRead(o0, "requestedAppMatches"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { phase: f0_v0, intent: f0_v1, sameMember: f0_v2, optedOut: f0_v3, requestedAppMatches: f0_v4 }; };
    const parsed: ProfileRead | undefined = parse_ProfileRead(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ProfileRead {
  //@ ensures inv(\result)
  return initial;
}
