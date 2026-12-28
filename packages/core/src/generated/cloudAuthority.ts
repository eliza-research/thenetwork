// GENERATED from spec/cloudAuthority.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) */
export type CheckPhase = "AwaitingProof" | "AwaitingDelegation" | "AwaitingGrantOwner" | "AwaitingCloud" | "AuthorityValid" | "AuthorityInvalid" | "AuthorityUnavailable";
/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) */
export interface AuthorityCheck { phase: CheckPhase; fromCache: boolean }
/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) */
export type CloudResponse = "CloudAccepted" | "CloudDenied" | "CloudUnavailable";
/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) */
export type CloudCachePublication = "PublishCloudValidation" | "ClearCloudValidation" | "KeepCloudValidation";

/** One variant per transition in the spec. */
export type Event =
  | { type: "useLocalSession"; cloudToken: boolean }
  | { type: "checkSiteProof"; bindingValid: boolean; proofLive: boolean; productionCloud: boolean; cacheLive: boolean }
  | { type: "finishCloudCheck"; answer: CloudResponse; proofLive: boolean }
  | { type: "checkGrantEnvelope"; envelopeValid: boolean; grantLive: boolean }
  | { type: "checkGrantDelegation"; delegationBound: boolean }
  | { type: "checkGrantOwner"; ownerCurrent: boolean; phoneEligible: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/cloudAuthority.md","transitions":{"useLocalSession":"Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked","checkSiteProof":"Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked","finishCloudCheck":"Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache","checkGrantEnvelope":"Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud","checkGrantDelegation":"Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud","checkGrantOwner":"Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud"},"guards":{"useLocalSession":"Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked","checkSiteProof":"Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked","finishCloudCheck":"Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache","checkGrantEnvelope":"Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud","checkGrantDelegation":"Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud","checkGrantOwner":"Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud"},"schemas":{"CheckPhase":"Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked","AuthorityCheck":"Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked","CloudResponse":"Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache","CloudCachePublication":"Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache"}};

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) */
export const initial: AuthorityCheck = { phase: "AwaitingProof", fromCache: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: AuthorityCheck): boolean {
  return alwaysOnlyValidChecksUseCache(current);
}

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function localSessionAllowed(cloudToken: boolean): boolean {
  return !cloudToken;
}

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function canUseLocalSession(check: AuthorityCheck): boolean {
  return check.phase === "AwaitingProof";
}

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function useLocalSession(check: AuthorityCheck, cloudToken: boolean): AuthorityCheck {
  //@ ensures (inv(check) && canUseLocalSession(check)) ==> alwaysOnlyValidChecksUseCache(\result)
  //@ ensures (inv(check) && canUseLocalSession(check)) ==> stepOnlyAnAuthorityResultFinishes(check, "useLocalSession", \result)
  return { ...check, phase: localSessionAllowed(cloudToken) ? "AuthorityValid" : "AuthorityInvalid" };
}

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function canCheckSiteProof(check: AuthorityCheck): boolean {
  return check.phase === "AwaitingProof";
}

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function checkSiteProof(check: AuthorityCheck, bindingValid: boolean, proofLive: boolean, productionCloud: boolean, cacheLive: boolean): AuthorityCheck {
  //@ ensures (inv(check) && canCheckSiteProof(check)) ==> alwaysOnlyValidChecksUseCache(\result)
  //@ ensures (inv(check) && canCheckSiteProof(check)) ==> stepOnlyAnAuthorityResultFinishes(check, "checkSiteProof", \result)
  return !bindingValid || !proofLive ? ({ ...check, phase: "AuthorityInvalid" } as AuthorityCheck) : (!productionCloud && cacheLive ? ({ phase: "AuthorityValid", fromCache: true } as AuthorityCheck) : ({ ...check, phase: "AwaitingCloud" } as AuthorityCheck));
}

/** Story: Keep site access tied to current Cloud authority / The app's authority and proof choose how a site session is checked (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function alwaysOnlyValidChecksUseCache(check: AuthorityCheck): boolean {
  return !check.fromCache || check.phase === "AuthorityValid";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function canFinishCloudCheck(check: AuthorityCheck): boolean {
  return check.phase === "AwaitingCloud";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function finishCloudCheck(check: AuthorityCheck, answer: CloudResponse, proofLive: boolean): AuthorityCheck {
  //@ ensures (inv(check) && canFinishCloudCheck(check)) ==> alwaysOnlyValidChecksUseCache(\result)
  //@ ensures (inv(check) && canFinishCloudCheck(check)) ==> stepOnlyAnAuthorityResultFinishes(check, "finishCloudCheck", \result)
  return { ...check, phase: !proofLive || answer === "CloudDenied" ? "AuthorityInvalid" : (answer === "CloudAccepted" ? "AuthorityValid" : "AuthorityUnavailable") };
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function stepOnlyAnAuthorityResultFinishes(before: AuthorityCheck, via: string, after: AuthorityCheck): boolean {
  return !(before.phase === "AwaitingCloud" && after.phase !== "AwaitingCloud") || via === "finishCloudCheck";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function sometimesChecksCloud(check: AuthorityCheck): boolean {
  return check.phase === "AwaitingCloud";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function sometimesAcceptsAuthority(check: AuthorityCheck): boolean {
  return check.phase === "AuthorityValid";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function sometimesCloudIsUnavailable(check: AuthorityCheck): boolean {
  return check.phase === "AuthorityUnavailable";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function cloudCachePublication(productionCloud: boolean, validationAccepted: boolean, roundCurrent: boolean): CloudCachePublication {
  return productionCloud ? "KeepCloudValidation" : (!validationAccepted ? "ClearCloudValidation" : (roundCurrent ? "PublishCloudValidation" : "KeepCloudValidation"));
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawInvalidatedCloudRoundCannotPublish(productionCloud: boolean, validationAccepted: boolean): boolean {
  //@ ensures \result === true
  return cloudCachePublication(productionCloud, validationAccepted, false) !== "PublishCloudValidation";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawCurrentStagingCloudRoundCanPublish(roundCurrent: boolean): boolean {
  //@ ensures \result === true
  return (cloudCachePublication(false, true, roundCurrent) === "PublishCloudValidation") === roundCurrent;
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawProductionLeavesCloudCacheUnchanged(validationAccepted: boolean, roundCurrent: boolean): boolean {
  //@ ensures \result === true
  return cloudCachePublication(true, validationAccepted, roundCurrent) === "KeepCloudValidation";
}

/** Story: Keep site access tied to current Cloud authority / Only a positive live Cloud response updates the cache (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawStagingRejectedValidationClearsTheCache(roundCurrent: boolean): boolean {
  //@ ensures \result === true
  return cloudCachePublication(false, false, roundCurrent) === "ClearCloudValidation";
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function canCheckGrantEnvelope(check: AuthorityCheck): boolean {
  return check.phase === "AwaitingProof";
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function checkGrantEnvelope(check: AuthorityCheck, envelopeValid: boolean, grantLive: boolean): AuthorityCheck {
  //@ ensures (inv(check) && canCheckGrantEnvelope(check)) ==> alwaysOnlyValidChecksUseCache(\result)
  //@ ensures (inv(check) && canCheckGrantEnvelope(check)) ==> stepOnlyAnAuthorityResultFinishes(check, "checkGrantEnvelope", \result)
  return { ...check, phase: envelopeValid && grantLive ? "AwaitingDelegation" : "AuthorityInvalid" };
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function canCheckGrantDelegation(check: AuthorityCheck): boolean {
  return check.phase === "AwaitingDelegation";
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function checkGrantDelegation(check: AuthorityCheck, delegationBound: boolean): AuthorityCheck {
  //@ ensures (inv(check) && canCheckGrantDelegation(check)) ==> alwaysOnlyValidChecksUseCache(\result)
  //@ ensures (inv(check) && canCheckGrantDelegation(check)) ==> stepOnlyAnAuthorityResultFinishes(check, "checkGrantDelegation", \result)
  return { ...check, phase: delegationBound ? "AwaitingGrantOwner" : "AuthorityInvalid" };
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function canCheckGrantOwner(check: AuthorityCheck): boolean {
  return check.phase === "AwaitingGrantOwner";
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function checkGrantOwner(check: AuthorityCheck, ownerCurrent: boolean, phoneEligible: boolean): AuthorityCheck {
  //@ ensures (inv(check) && canCheckGrantOwner(check)) ==> alwaysOnlyValidChecksUseCache(\result)
  //@ ensures (inv(check) && canCheckGrantOwner(check)) ==> stepOnlyAnAuthorityResultFinishes(check, "checkGrantOwner", \result)
  return { ...check, phase: ownerCurrent && phoneEligible ? "AwaitingCloud" : "AuthorityInvalid" };
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function grantResourceMatches(productionCloud: boolean, resource: string, standardMcp: string, openAiMcp: string): boolean {
  return productionCloud && (resource === standardMcp || resource === openAiMcp);
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function grantExpiresAt(sessionExpiry: number, identityExpiry: number): number {
  return sessionExpiry <= identityExpiry ? sessionExpiry : identityExpiry;
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawGrantNeverOutlivesSessionOrIdentity(sessionExpiry: number, identityExpiry: number): boolean {
  //@ ensures \result === true
  return grantExpiresAt(sessionExpiry, identityExpiry) <= sessionExpiry && grantExpiresAt(sessionExpiry, identityExpiry) <= identityExpiry;
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawGrantResourceNeedsProductionCloud(resource: string, standardMcp: string, openAiMcp: string): boolean {
  //@ ensures \result === true
  return !grantResourceMatches(false, resource, standardMcp, openAiMcp);
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawGrantNeedsCurrentOwner(phoneEligible: boolean): boolean {
  //@ ensures \result === true
  return checkGrantOwner(initial, false, phoneEligible).phase === "AuthorityInvalid";
}

/** Story: Use a grant only for its bound identity / Grant validation checks envelope and owner before asking Cloud (spec/cloudAuthority.md) @throws {never} */
//@ pure
export function lawExpiredGrantIsInvalid(envelopeValid: boolean): boolean {
  //@ ensures \result === true
  return checkGrantEnvelope(initial, envelopeValid, false).phase === "AuthorityInvalid";
}

function adapter_field_cloudAuthority(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: AuthorityCheck, event: Event): boolean {
  if (event.type === "useLocalSession") return canUseLocalSession(current);
  if (event.type === "checkSiteProof") return canCheckSiteProof(current);
  if (event.type === "finishCloudCheck") return canFinishCloudCheck(current);
  if (event.type === "checkGrantEnvelope") return canCheckGrantEnvelope(current);
  if (event.type === "checkGrantDelegation") return canCheckGrantDelegation(current);
  if (event.type === "checkGrantOwner") return canCheckGrantOwner(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: AuthorityCheck, event: Event): AuthorityCheck {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "useLocalSession") return canUseLocalSession(current) ? useLocalSession(current, event.cloudToken) : current;
  if (event.type === "checkSiteProof") return canCheckSiteProof(current) ? checkSiteProof(current, event.bindingValid, event.proofLive, event.productionCloud, event.cacheLive) : current;
  if (event.type === "finishCloudCheck") return canFinishCloudCheck(current) ? finishCloudCheck(current, event.answer, event.proofLive) : current;
  if (event.type === "checkGrantEnvelope") return canCheckGrantEnvelope(current) ? checkGrantEnvelope(current, event.envelopeValid, event.grantLive) : current;
  if (event.type === "checkGrantDelegation") return canCheckGrantDelegation(current) ? checkGrantDelegation(current, event.delegationBound) : current;
  if (event.type === "checkGrantOwner") return canCheckGrantOwner(current) ? checkGrantOwner(current, event.ownerCurrent, event.phoneEligible) : current;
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
    if (type === "useLocalSession") { const r0 = Object.hasOwn(raw, "cloudToken") ? raw["cloudToken"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "useLocalSession", cloudToken: p0 }; }
    if (type === "checkSiteProof") { const r0 = Object.hasOwn(raw, "bindingValid") ? raw["bindingValid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "proofLive") ? raw["proofLive"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "productionCloud") ? raw["productionCloud"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "cacheLive") ? raw["cacheLive"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "checkSiteProof", bindingValid: p0, proofLive: p1, productionCloud: p2, cacheLive: p3 }; }
    if (type === "finishCloudCheck") { const r0 = Object.hasOwn(raw, "answer") ? raw["answer"] : undefined; const p0 = (r0 === "CloudAccepted" || r0 === "CloudDenied" || r0 === "CloudUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "proofLive") ? raw["proofLive"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "finishCloudCheck", answer: p0, proofLive: p1 }; }
    if (type === "checkGrantEnvelope") { const r0 = Object.hasOwn(raw, "envelopeValid") ? raw["envelopeValid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "grantLive") ? raw["grantLive"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkGrantEnvelope", envelopeValid: p0, grantLive: p1 }; }
    if (type === "checkGrantDelegation") { const r0 = Object.hasOwn(raw, "delegationBound") ? raw["delegationBound"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkGrantDelegation", delegationBound: p0 }; }
    if (type === "checkGrantOwner") { const r0 = Object.hasOwn(raw, "ownerCurrent") ? raw["ownerCurrent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "phoneEligible") ? raw["phoneEligible"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkGrantOwner", ownerCurrent: p0, phoneEligible: p1 }; }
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
export function parseState(x: unknown): AuthorityCheck | undefined {
  try {
    const parse_AuthorityCheck = (v: unknown): AuthorityCheck | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_cloudAuthority(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingProof" || f0_r0 === "AwaitingDelegation" || f0_r0 === "AwaitingGrantOwner" || f0_r0 === "AwaitingCloud" || f0_r0 === "AuthorityValid" || f0_r0 === "AuthorityInvalid" || f0_r0 === "AuthorityUnavailable") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_cloudAuthority(o0, "fromCache"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, fromCache: f0_v1 }; };
    const parsed: AuthorityCheck | undefined = parse_AuthorityCheck(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): AuthorityCheck {
  //@ ensures inv(\result)
  return initial;
}
