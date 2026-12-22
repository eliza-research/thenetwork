// GENERATED from spec/oauthTokenLifecycle.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) */
export type TokenPhase = "Beginning" | "CheckingCodeBinding" | "CheckingGrant" | "CheckingAuthority" | "CheckingRefreshBinding" | "AwaitingConsumption" | "AwaitingRotation" | "TokensReady" | "RevokeGrant" | "Refused" | "RetryAuthority";
/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) */
export type TokenReason = "NoReason" | "InvalidGrant" | "CodeExpired" | "RedirectMismatch" | "VerifierMismatch" | "InvalidScope" | "InvalidTarget";
/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) */
export interface TokenFlow { phase: TokenPhase; reason: TokenReason; refresh: boolean }
/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) */
export type TokenAuthority = "Current" | "Invalid" | "Unavailable";
/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) */
export type CodeExchangeResult = "CodeNotCommitted" | "CodeAlreadyUsed" | "CodePairCommitted";
/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) */
export type RefreshRotationResult = "RefreshNotCommitted" | "RefreshAlreadyUsed" | "RefreshPairCommitted";
/** Story: Use and renew an approved connector grant / Revocation affects credentials owned by the authenticated client (spec/oauthTokenLifecycle.md) */
export type Revocation = "NoChange" | "EndAccess" | "EndGrant";

/** One variant per transition in the spec. */
export type Event =
  | { type: "readCode"; clientMatches: boolean; used: boolean; live: boolean }
  | { type: "readCodeBinding"; redirectMatches: boolean; verifierMatches: boolean; resourceMatches: boolean }
  | { type: "readRefresh"; refreshMatches: boolean }
  | { type: "readGrant"; grantLive: boolean }
  | { type: "readAuthority"; credentialLive: boolean; authority: TokenAuthority }
  | { type: "readRefreshBinding"; scopeAllowed: boolean; resourceMatches: boolean; bothLive: boolean }
  | { type: "readCodeExchange"; result: CodeExchangeResult }
  | { type: "recordRotation"; result: RefreshRotationResult };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/oauthTokenLifecycle.md","transitions":{"readCode":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","readCodeBinding":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","readRefresh":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","readGrant":"Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent","readAuthority":"Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent","readRefreshBinding":"Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent","readCodeExchange":"Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage","recordRotation":"Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage"},"guards":{"readCode":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","readCodeBinding":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","readRefresh":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","readGrant":"Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent","readAuthority":"Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent","readRefreshBinding":"Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent","readCodeExchange":"Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage","recordRotation":"Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage"},"schemas":{"TokenPhase":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","TokenReason":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","TokenFlow":"Story: Use and renew an approved connector grant / Each token request must match its own credential binding","TokenAuthority":"Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent","CodeExchangeResult":"Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage","RefreshRotationResult":"Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage","Revocation":"Story: Use and renew an approved connector grant / Revocation affects credentials owned by the authenticated client"}};

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) */
export const initial: TokenFlow = { phase: "Beginning", reason: "NoReason", refresh: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: TokenFlow): boolean {
  return true;
}

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function refuse(reason: TokenReason, flow: TokenFlow): TokenFlow {
  return { ...flow, phase: "Refused", reason: reason };
}

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canReadCode(flow: TokenFlow): boolean {
  return flow.phase === "Beginning";
}

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function readCode(flow: TokenFlow, clientMatches: boolean, used: boolean, live: boolean): TokenFlow {
  //@ ensures (inv(flow) && canReadCode(flow)) ==> stepTokensRequireStorage(flow, "readCode", \result)
  return !clientMatches ? refuse("InvalidGrant", flow) : (used ? ({ ...flow, phase: "RevokeGrant" } as TokenFlow) : (!live ? refuse("CodeExpired", flow) : ({ ...flow, phase: "CheckingCodeBinding" } as TokenFlow)));
}

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canReadCodeBinding(flow: TokenFlow): boolean {
  return flow.phase === "CheckingCodeBinding";
}

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function readCodeBinding(flow: TokenFlow, redirectMatches: boolean, verifierMatches: boolean, resourceMatches: boolean): TokenFlow {
  //@ ensures (inv(flow) && canReadCodeBinding(flow)) ==> stepTokensRequireStorage(flow, "readCodeBinding", \result)
  return !redirectMatches ? refuse("RedirectMismatch", flow) : (!verifierMatches ? refuse("VerifierMismatch", flow) : (!resourceMatches ? refuse("InvalidTarget", flow) : ({ ...flow, phase: "CheckingGrant" } as TokenFlow)));
}

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canReadRefresh(flow: TokenFlow): boolean {
  return flow.phase === "Beginning";
}

/** Story: Use and renew an approved connector grant / Each token request must match its own credential binding (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function readRefresh(flow: TokenFlow, refreshMatches: boolean): TokenFlow {
  //@ ensures (inv(flow) && canReadRefresh(flow)) ==> stepTokensRequireStorage(flow, "readRefresh", \result)
  return refreshMatches ? ({ ...flow, phase: "CheckingGrant", refresh: true } as TokenFlow) : refuse("InvalidGrant", flow);
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function accessTokenAuthority(credentialLive: boolean, authority: TokenAuthority): TokenAuthority {
  return !credentialLive ? "Invalid" : authority;
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function lawExpiredAccessTokenIsInvalid(authority: TokenAuthority): boolean {
  //@ ensures \result === true
  return accessTokenAuthority(false, authority) === "Invalid";
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function lawBannedAccessTokenIsInvalid(credentialLive: boolean): boolean {
  //@ ensures \result === true
  return accessTokenAuthority(credentialLive, "Invalid") === "Invalid";
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canReadGrant(flow: TokenFlow): boolean {
  return flow.phase === "CheckingGrant";
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function readGrant(flow: TokenFlow, grantLive: boolean): TokenFlow {
  //@ ensures (inv(flow) && canReadGrant(flow)) ==> stepTokensRequireStorage(flow, "readGrant", \result)
  return grantLive ? ({ ...flow, phase: "CheckingAuthority" } as TokenFlow) : refuse("InvalidGrant", flow);
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canReadAuthority(flow: TokenFlow): boolean {
  return flow.phase === "CheckingAuthority";
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function readAuthority(flow: TokenFlow, credentialLive: boolean, authority: TokenAuthority): TokenFlow {
  //@ ensures (inv(flow) && canReadAuthority(flow)) ==> stepTokensRequireStorage(flow, "readAuthority", \result)
  return !credentialLive ? refuse("InvalidGrant", flow) : (authority === "Unavailable" ? ({ ...flow, phase: "RetryAuthority" } as TokenFlow) : (authority === "Invalid" ? refuse("InvalidGrant", flow) : ({ ...flow, phase: flow.refresh ? "CheckingRefreshBinding" : "AwaitingConsumption" } as TokenFlow)));
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canReadRefreshBinding(flow: TokenFlow): boolean {
  return flow.phase === "CheckingRefreshBinding";
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function readRefreshBinding(flow: TokenFlow, scopeAllowed: boolean, resourceMatches: boolean, bothLive: boolean): TokenFlow {
  //@ ensures (inv(flow) && canReadRefreshBinding(flow)) ==> stepTokensRequireStorage(flow, "readRefreshBinding", \result)
  return !scopeAllowed ? refuse("InvalidScope", flow) : (!resourceMatches ? refuse("InvalidTarget", flow) : (!bothLive ? refuse("InvalidGrant", flow) : ({ ...flow, phase: "AwaitingRotation" } as TokenFlow)));
}

/** Story: Use and renew an approved connector grant / The request needs current grant authority and must stay within its consent (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function codeCanBeConsumed(flow: TokenFlow, bothLive: boolean): boolean {
  return flow.phase === "AwaitingConsumption" && bothLive;
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function codeExchangeMayCommit(grantExactAndUnrevoked: boolean, codeExact: boolean, codeUnused: boolean, at: number, grantEndsAt: number, codeEndsAt: number): boolean {
  return grantExactAndUnrevoked && codeExact && codeUnused && at < grantEndsAt && at < codeEndsAt;
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function lawEndedGrantCannotCommitCode(codeExact: boolean, codeUnused: boolean, at: number, grantEndsAt: number, codeEndsAt: number): boolean {
  //@ ensures \result === true
  return !codeExchangeMayCommit(false, codeExact, codeUnused, at, grantEndsAt, codeEndsAt);
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canReadCodeExchange(flow: TokenFlow): boolean {
  return flow.phase === "AwaitingConsumption";
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function readCodeExchange(flow: TokenFlow, result: CodeExchangeResult): TokenFlow {
  //@ ensures (inv(flow) && canReadCodeExchange(flow)) ==> stepTokensRequireStorage(flow, "readCodeExchange", \result)
  return result === "CodeAlreadyUsed" ? ({ ...flow, phase: "RevokeGrant" } as TokenFlow) : (result === "CodePairCommitted" ? ({ ...flow, phase: "TokensReady" } as TokenFlow) : refuse("InvalidGrant", flow));
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function refreshStoredAuthorityCurrent(grantExactAndUnrevoked: boolean, refreshExactAndUnrevoked: boolean, at: number, grantEndsAt: number, refreshEndsAt: number): boolean {
  return grantExactAndUnrevoked && refreshExactAndUnrevoked && at < grantEndsAt && at < refreshEndsAt;
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function lawExpiredRefreshCannotBeCommitted(grantExactAndUnrevoked: boolean, refreshExactAndUnrevoked: boolean, at: number, grantEndsAt: number, refreshEndsAt: number): boolean {
  //@ ensures \result === true
  return !(refreshEndsAt <= at) || !refreshStoredAuthorityCurrent(grantExactAndUnrevoked, refreshExactAndUnrevoked, at, grantEndsAt, refreshEndsAt);
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function canRecordRotation(flow: TokenFlow): boolean {
  return flow.phase === "AwaitingRotation";
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function recordRotation(flow: TokenFlow, result: RefreshRotationResult): TokenFlow {
  //@ ensures (inv(flow) && canRecordRotation(flow)) ==> stepTokensRequireStorage(flow, "recordRotation", \result)
  return result === "RefreshAlreadyUsed" ? ({ ...flow, phase: "RevokeGrant" } as TokenFlow) : (result === "RefreshPairCommitted" ? ({ ...flow, phase: "TokensReady" } as TokenFlow) : refuse("InvalidGrant", flow));
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function lawOnlyLiveRefreshReuseEndsGrant(flow: TokenFlow, result: RefreshRotationResult): boolean {
  //@ ensures \result === true
  return (recordRotation(flow, result).phase === "RevokeGrant") === (result === "RefreshAlreadyUsed");
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function stepTokensRequireStorage(before: TokenFlow, via: string, after: TokenFlow): boolean {
  return !(after.phase === "TokensReady") || ((via === "readCodeExchange" && before.phase === "AwaitingConsumption") || (via === "recordRotation" && before.phase === "AwaitingRotation"));
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function sometimesCanIssue(flow: TokenFlow): boolean {
  return flow.phase === "TokensReady" && !flow.refresh;
}

/** Story: Use and renew an approved connector grant / Token issuance requires consumption or rotation in storage (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function sometimesCanRefresh(flow: TokenFlow): boolean {
  return flow.phase === "TokensReady" && flow.refresh;
}

/** Story: Use and renew an approved connector grant / Revocation affects credentials owned by the authenticated client (spec/oauthTokenLifecycle.md) @throws {never} */
//@ pure
export function tokenRevocation(clientOwns: boolean, refresh: boolean): Revocation {
  return !clientOwns ? "NoChange" : (refresh ? "EndGrant" : "EndAccess");
}

function adapter_field_oauthTokenLifecycle(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: TokenFlow, event: Event): boolean {
  if (event.type === "readCode") return canReadCode(current);
  if (event.type === "readCodeBinding") return canReadCodeBinding(current);
  if (event.type === "readRefresh") return canReadRefresh(current);
  if (event.type === "readGrant") return canReadGrant(current);
  if (event.type === "readAuthority") return canReadAuthority(current);
  if (event.type === "readRefreshBinding") return canReadRefreshBinding(current);
  if (event.type === "readCodeExchange") return canReadCodeExchange(current);
  if (event.type === "recordRotation") return canRecordRotation(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: TokenFlow, event: Event): TokenFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "readCode") return canReadCode(current) ? readCode(current, event.clientMatches, event.used, event.live) : current;
  if (event.type === "readCodeBinding") return canReadCodeBinding(current) ? readCodeBinding(current, event.redirectMatches, event.verifierMatches, event.resourceMatches) : current;
  if (event.type === "readRefresh") return canReadRefresh(current) ? readRefresh(current, event.refreshMatches) : current;
  if (event.type === "readGrant") return canReadGrant(current) ? readGrant(current, event.grantLive) : current;
  if (event.type === "readAuthority") return canReadAuthority(current) ? readAuthority(current, event.credentialLive, event.authority) : current;
  if (event.type === "readRefreshBinding") return canReadRefreshBinding(current) ? readRefreshBinding(current, event.scopeAllowed, event.resourceMatches, event.bothLive) : current;
  if (event.type === "readCodeExchange") return canReadCodeExchange(current) ? readCodeExchange(current, event.result) : current;
  if (event.type === "recordRotation") return canRecordRotation(current) ? recordRotation(current, event.result) : current;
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
    if (type === "readCode") { const r0 = Object.hasOwn(raw, "clientMatches") ? raw["clientMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "used") ? raw["used"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "live") ? raw["live"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "readCode", clientMatches: p0, used: p1, live: p2 }; }
    if (type === "readCodeBinding") { const r0 = Object.hasOwn(raw, "redirectMatches") ? raw["redirectMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "verifierMatches") ? raw["verifierMatches"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "resourceMatches") ? raw["resourceMatches"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "readCodeBinding", redirectMatches: p0, verifierMatches: p1, resourceMatches: p2 }; }
    if (type === "readRefresh") { const r0 = Object.hasOwn(raw, "refreshMatches") ? raw["refreshMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readRefresh", refreshMatches: p0 }; }
    if (type === "readGrant") { const r0 = Object.hasOwn(raw, "grantLive") ? raw["grantLive"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readGrant", grantLive: p0 }; }
    if (type === "readAuthority") { const r0 = Object.hasOwn(raw, "credentialLive") ? raw["credentialLive"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "authority") ? raw["authority"] : undefined; const p1 = (r1 === "Current" || r1 === "Invalid" || r1 === "Unavailable") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "readAuthority", credentialLive: p0, authority: p1 }; }
    if (type === "readRefreshBinding") { const r0 = Object.hasOwn(raw, "scopeAllowed") ? raw["scopeAllowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "resourceMatches") ? raw["resourceMatches"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "bothLive") ? raw["bothLive"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "readRefreshBinding", scopeAllowed: p0, resourceMatches: p1, bothLive: p2 }; }
    if (type === "readCodeExchange") { const r0 = Object.hasOwn(raw, "result") ? raw["result"] : undefined; const p0 = (r0 === "CodeNotCommitted" || r0 === "CodeAlreadyUsed" || r0 === "CodePairCommitted") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readCodeExchange", result: p0 }; }
    if (type === "recordRotation") { const r0 = Object.hasOwn(raw, "result") ? raw["result"] : undefined; const p0 = (r0 === "RefreshNotCommitted" || r0 === "RefreshAlreadyUsed" || r0 === "RefreshPairCommitted") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordRotation", result: p0 }; }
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
export function parseState(x: unknown): TokenFlow | undefined {
  try {
    const parse_TokenFlow = (v: unknown): TokenFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_oauthTokenLifecycle(o0, "phase"); const f0_v0 = (f0_r0 === "Beginning" || f0_r0 === "CheckingCodeBinding" || f0_r0 === "CheckingGrant" || f0_r0 === "CheckingAuthority" || f0_r0 === "CheckingRefreshBinding" || f0_r0 === "AwaitingConsumption" || f0_r0 === "AwaitingRotation" || f0_r0 === "TokensReady" || f0_r0 === "RevokeGrant" || f0_r0 === "Refused" || f0_r0 === "RetryAuthority") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_oauthTokenLifecycle(o0, "reason"); const f0_v1 = (f0_r1 === "NoReason" || f0_r1 === "InvalidGrant" || f0_r1 === "CodeExpired" || f0_r1 === "RedirectMismatch" || f0_r1 === "VerifierMismatch" || f0_r1 === "InvalidScope" || f0_r1 === "InvalidTarget") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_oauthTokenLifecycle(o0, "refresh"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, reason: f0_v1, refresh: f0_v2 }; };
    const parsed: TokenFlow | undefined = parse_TokenFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): TokenFlow {
  //@ ensures inv(\result)
  return initial;
}
