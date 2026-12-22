// GENERATED from spec/photoUploadLink.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { textPhotoLineAllowed as photoPolicy_textPhotoLineAllowed, lawDedicatedOtherLineCannotTakeLovePhoto as photoPolicy_lawDedicatedOtherLineCannotTakeLovePhoto, photoSubjectAllowed as photoPolicy_photoSubjectAllowed, lawRatingRequiresAdult as photoPolicy_lawRatingRequiresAdult, uploadMaxBytes as photoPolicy_uploadMaxBytes, uploadMaxPerPerson as photoPolicy_uploadMaxPerPerson, ratingMaxPhotos as photoPolicy_ratingMaxPhotos, ratingMaxBytes as photoPolicy_ratingMaxBytes, photoMaxPerMessage as photoPolicy_photoMaxPerMessage, photoSlotsFull as photoPolicy_photoSlotsFull } from "./photoPolicy.ts";

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) */
export type UploadLinkPhase = "UploadLinkNone" | "UploadLinkOpen" | "UploadLinkSpent" | "UploadLinkRefused";
/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) */
export interface PhotoUploadLink { phase: UploadLinkPhase; issuedAt: number; expiresAt: number }
/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) */
export interface UploadLinkHolder { takesPhotos: boolean; adult: boolean; banned: boolean; held: boolean; liveMember: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "issueUploadLink"; holder: UploadLinkHolder; at: number }
  | { type: "redeemUploadLink"; holder: UploadLinkHolder; sameApp: boolean; at: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/photoUploadLink.md","transitions":{"issueUploadLink":"Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held","redeemUploadLink":"Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible"},"guards":{"issueUploadLink":"Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held","redeemUploadLink":"Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible"},"schemas":{"UploadLinkPhase":"Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held","PhotoUploadLink":"Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held","UploadLinkHolder":"Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held"}};

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) */
export const photoUploadLinkTtlMs: number = 900000;
/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) */
export const initial: PhotoUploadLink = { phase: "UploadLinkNone", issuedAt: 0, expiresAt: 0 };
/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) */
export const allowedUploadHolder: UploadLinkHolder = { takesPhotos: true, adult: true, banned: false, held: false, liveMember: true };
/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) */
export const photoUploadLinksPerDay: number = 6;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhotoUploadLink): boolean {
  return alwaysIssuedLinkLastsFifteenMinutes(current);
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function uploadLinkHolderAllowed(holder: UploadLinkHolder): boolean {
  return holder.takesPhotos && holder.adult && !holder.banned && !holder.held && holder.liveMember;
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function uploadLinkDailyLimitReached(issuedToday: number): boolean {
  return issuedToday >= photoUploadLinksPerDay;
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function canIssueUploadLink(link: PhotoUploadLink): boolean {
  return link.phase === "UploadLinkNone";
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function issueUploadLink(link: PhotoUploadLink, holder: UploadLinkHolder, at: number): PhotoUploadLink {
  //@ ensures (inv(link) && canIssueUploadLink(link)) ==> alwaysIssuedLinkLastsFifteenMinutes(\result)
  //@ ensures (inv(link) && canIssueUploadLink(link)) ==> stepClosedLinkStaysClosed(link, \result)
  return uploadLinkHolderAllowed(holder) ? ({ phase: "UploadLinkOpen", issuedAt: at, expiresAt: exact_photoUploadLink(at + photoUploadLinkTtlMs) } as PhotoUploadLink) : ({ ...link, phase: "UploadLinkRefused" } as PhotoUploadLink);
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function alwaysIssuedLinkLastsFifteenMinutes(link: PhotoUploadLink): boolean {
  return !(link.phase === "UploadLinkOpen" || link.phase === "UploadLinkSpent") || link.expiresAt === exact_photoUploadLink(link.issuedAt + photoUploadLinkTtlMs);
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function lawMinorGetsNoLink(holder: UploadLinkHolder, at: number): boolean {
  //@ ensures \result === true
  return !(!holder.adult) || issueUploadLink(initial, holder, at).phase === "UploadLinkRefused";
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function sometimesLinkOpen(link: PhotoUploadLink): boolean {
  return link.phase === "UploadLinkOpen";
}

/** Story: Add my photos with a private one-time link / A link is issued only to an adult live member of a photo app who is not banned or held (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function sometimesLinkRefused(link: PhotoUploadLink): boolean {
  return link.phase === "UploadLinkRefused";
}

/** Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function uploadLinkUsable(link: PhotoUploadLink, holder: UploadLinkHolder, sameApp: boolean, at: number): boolean {
  return link.phase === "UploadLinkOpen" && at < link.expiresAt && sameApp && uploadLinkHolderAllowed(holder);
}

/** Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function canRedeemUploadLink(link: PhotoUploadLink): boolean {
  return link.phase === "UploadLinkOpen";
}

/** Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function redeemUploadLink(link: PhotoUploadLink, holder: UploadLinkHolder, sameApp: boolean, at: number): PhotoUploadLink {
  //@ ensures (inv(link) && canRedeemUploadLink(link)) ==> alwaysIssuedLinkLastsFifteenMinutes(\result)
  //@ ensures (inv(link) && canRedeemUploadLink(link)) ==> stepClosedLinkStaysClosed(link, \result)
  return { ...link, phase: uploadLinkUsable(link, holder, sameApp, at) ? "UploadLinkSpent" : "UploadLinkRefused" };
}

/** Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function stepClosedLinkStaysClosed(before: PhotoUploadLink, after: PhotoUploadLink): boolean {
  return !(before.phase === "UploadLinkSpent" || before.phase === "UploadLinkRefused") || after.phase === before.phase;
}

/** Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function lawExpiredLinkNeverUploads(holder: UploadLinkHolder, sameApp: boolean, at: number): boolean {
  //@ ensures \result === true
  const local_0: PhotoUploadLink = issueUploadLink(initial, holder, at);
  return redeemUploadLink(local_0, holder, sameApp, exact_photoUploadLink(at + photoUploadLinkTtlMs)).phase !== "UploadLinkSpent";
}

/** Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function lawMinorNeverUploads(link: PhotoUploadLink, holder: UploadLinkHolder, sameApp: boolean, at: number): boolean {
  //@ ensures \result === true
  return !(!holder.adult) || !uploadLinkUsable(link, holder, sameApp, at);
}

/** Story: Add my photos with a private one-time link / A link uploads once, before it expires, on its own app, for a holder who is still eligible (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function sometimesLinkSpent(link: PhotoUploadLink): boolean {
  return link.phase === "UploadLinkSpent";
}

/** Story: Add my photos with a private one-time link / A status check says whether a link can still upload, and does not use it (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function lawOpenStatusMeansTheUseUploads(holder: UploadLinkHolder, sameApp: boolean, at: number): boolean {
  //@ ensures \result === true
  const local_1: PhotoUploadLink = issueUploadLink(initial, holder, at);
  return !uploadLinkUsable(local_1, holder, sameApp, at) || redeemUploadLink(local_1, holder, sameApp, at).phase === "UploadLinkSpent";
}

/** Story: Add my photos with a private one-time link / A status check says whether a link can still upload, and does not use it (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function lawClosedStatusMeansTheUseStoresNothing(holder: UploadLinkHolder, sameApp: boolean, at: number): boolean {
  //@ ensures \result === true
  const local_2: PhotoUploadLink = issueUploadLink(initial, holder, at);
  return !(!uploadLinkUsable(local_2, holder, sameApp, at)) || redeemUploadLink(local_2, holder, sameApp, at).phase !== "UploadLinkSpent";
}

/** Story: Add my photos with a private one-time link / One link use carries one to four photos of at most four MiB each and eight MiB in all (spec/photoUploadLink.md) @throws {never} */
//@ pure
export function uploadLinkBatchAllowed(count: number, largestBytes: number, totalBytes: number): boolean {
  return count >= 1 && count <= photoPolicy_ratingMaxPhotos && largestBytes >= 1 && largestBytes <= photoPolicy_ratingMaxBytes && totalBytes >= largestBytes && totalBytes <= photoPolicy_uploadMaxBytes;
}

function adapter_field_photoUploadLink(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhotoUploadLink, event: Event): boolean {
  if (event.type === "issueUploadLink") return canIssueUploadLink(current);
  if (event.type === "redeemUploadLink") return canRedeemUploadLink(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhotoUploadLink, event: Event): PhotoUploadLink {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "issueUploadLink") return canIssueUploadLink(current) ? issueUploadLink(current, event.holder, event.at) : current;
  if (event.type === "redeemUploadLink") return canRedeemUploadLink(current) ? redeemUploadLink(current, event.holder, event.sameApp, event.at) : current;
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
    const parse_UploadLinkHolder = (v: unknown): UploadLinkHolder | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "takesPhotos") ? o0["takesPhotos"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "adult") ? o0["adult"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "banned") ? o0["banned"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "held") ? o0["held"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "liveMember") ? o0["liveMember"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { takesPhotos: f0_v0, adult: f0_v1, banned: f0_v2, held: f0_v3, liveMember: f0_v4 }; };
    if (type === "issueUploadLink") { const r0 = Object.hasOwn(raw, "holder") ? raw["holder"] : undefined; const p0 = parse_UploadLinkHolder(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "at") ? raw["at"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "issueUploadLink", holder: p0, at: p1 }; }
    if (type === "redeemUploadLink") { const r0 = Object.hasOwn(raw, "holder") ? raw["holder"] : undefined; const p0 = parse_UploadLinkHolder(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "sameApp") ? raw["sameApp"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "at") ? raw["at"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "redeemUploadLink", holder: p0, sameApp: p1, at: p2 }; }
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
export function parseState(x: unknown): PhotoUploadLink | undefined {
  try {
    const parse_PhotoUploadLink = (v: unknown): PhotoUploadLink | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_photoUploadLink(o0, "phase"); const f0_v0 = (f0_r0 === "UploadLinkNone" || f0_r0 === "UploadLinkOpen" || f0_r0 === "UploadLinkSpent" || f0_r0 === "UploadLinkRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_photoUploadLink(o0, "issuedAt"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_photoUploadLink(o0, "expiresAt"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, issuedAt: f0_v1, expiresAt: f0_v2 }; };
    const parsed: PhotoUploadLink | undefined = parse_PhotoUploadLink(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhotoUploadLink {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_photoUploadLink(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
