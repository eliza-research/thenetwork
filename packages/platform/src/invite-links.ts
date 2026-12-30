import { publicAppId } from "../../core/src/types.ts";
import { randomBytes } from "node:crypto";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { memberInviteWindowMs } from "@thenetwork/core/rules/memberInvitation";
import type { AppId } from "./apps.ts";
import { keyedHash } from "./phone.ts";

export interface ReferralJoin {
  tokenHash: string;
  inviterMemberId: string;
}

export class InvitationUnavailable extends Error {
  constructor() { super("Invitation is unavailable"); }
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const RELATIONSHIPS = new Set<HeldMemberInvitation["relationship"]>(["friend", "coworker", "roommate", "family"]);
const DEPTHS = new Set<HeldMemberInvitation["depth"]>(["met_once", "somewhat", "well"]);
const REVIEW_REASONS = new Set<ReviewReason>(["weak_vouch", "burst", "risk_language"]);

function isCleanIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !CONTROL_CHAR_RE.test(value);
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64_RE.test(value);
}

function requireKey(key: unknown): string {
  if (typeof key !== "string" || key.trim().length === 0) {
    throw new RangeError("Invitation HMAC key must be a non-empty string");
  }
  return key;
}

function requireIdentifier(value: unknown, name: string): string {
  if (!isCleanIdentifier(value)) {
    throw new RangeError(`${name} must be a non-empty string without leading/trailing whitespace or control characters`);
  }
  return value;
}

function requireTimestamp(value: unknown, name: string): Date {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer timestamp`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`${name} is outside the valid Date range`);
  }
  return date;
}

function requireDurationMonths(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1500) {
    throw new RangeError("durationMonths must be an integer between 0 and 1500");
  }
  return value;
}

export function memberInvitationHash(key: string, app: AppId, token: string): string | undefined {
  const secret = requireKey(key);
  if (typeof token !== "string") return;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || Buffer.from(token, "base64url").toString("base64url") !== token) return;
  return keyedHash(secret, `member_invitation:${publicAppId(app)}:${token}`);
}

export function newMemberInvitation(key: string, app: AppId): { token: string; tokenHash: string } {
  const secret = requireKey(key);
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: keyedHash(secret, `member_invitation:${publicAppId(app)}:${token}`) };
}

export async function storeMemberInvitation(
  tx: SQL, app: AppId, referral: ReferralJoin, relationship: string, now: number,
  expiresAt = now + memberInviteWindowMs, evidence?: Pick<HeldMemberInvitation, "durationMonths" | "depth">,
): Promise<void> {
  if (!referral || !isHex64(referral.tokenHash)) {
    throw new RangeError("referral.tokenHash must be a 64-character lowercase hex digest");
  }
  const inviterMemberId = requireIdentifier(referral.inviterMemberId, "referral.inviterMemberId");
  if (!RELATIONSHIPS.has(relationship as HeldMemberInvitation["relationship"])) {
    throw new RangeError(`Invalid invitation relationship: ${String(relationship)}`);
  }
  const issuedDate = requireTimestamp(now, "now");
  const expiresDate = requireTimestamp(expiresAt, "expiresAt");
  if (expiresAt <= now) {
    throw new RangeError("expiresAt must be strictly greater than now");
  }
  const durationMonths = evidence === undefined ? null : requireDurationMonths(evidence.durationMonths);
  const depth = evidence === undefined ? null : evidence.depth;
  if (depth !== null && !DEPTHS.has(depth)) {
    throw new RangeError(`Invalid invitation depth: ${String(depth)}`);
  }
  await tx`insert into platform.member_invitations (app_id, token_hash, inviter_member_id, relationship, issued_at, expires_at, duration_months, depth)
    values (${app}, ${referral.tokenHash}, ${inviterMemberId}, ${relationship}, ${issuedDate}, ${expiresDate},
      ${durationMonths}, ${depth})`;
}

export async function findMemberInvitation(tx: SQL, app: AppId, tokenHash: string, now: number): Promise<ReferralJoin | undefined> {
  const nowDate = requireTimestamp(now, "now");
  if (!isHex64(tokenHash)) return;
  const [row] = await tx`select inviter_member_id from platform.member_invitations
    where app_id=${app} and token_hash=${tokenHash} and issued_at<=${nowDate} and expires_at>${nowDate} and redeemed_at is null`;
  if (row) return { tokenHash, inviterMemberId: row.inviter_member_id as string };
}

export async function consumeMemberInvitation(tx: SQL, app: AppId, referral: ReferralJoin, inviteeMemberId: string, now: number, verifiedRecipientHash?: string): Promise<void> {
  const nowDate = requireTimestamp(now, "now");
  if (!referral || !isHex64(referral.tokenHash) || !isCleanIdentifier(referral.inviterMemberId) || !isCleanIdentifier(inviteeMemberId)) {
    throw new InvitationUnavailable();
  }
  if (referral.inviterMemberId === inviteeMemberId) {
    throw new InvitationUnavailable();
  }
  if (verifiedRecipientHash !== undefined && !isHex64(verifiedRecipientHash)) {
    throw new InvitationUnavailable();
  }
  const rows = await tx`update platform.member_invitations set redeemed_member_id=${inviteeMemberId}, redeemed_at=${nowDate}
    where app_id=${app} and token_hash=${referral.tokenHash} and inviter_member_id=${referral.inviterMemberId}
      and inviter_member_id<>${inviteeMemberId} and redeemed_at is null and issued_at<=${nowDate} and expires_at>${nowDate}
      and expected_recipient_hash is not distinct from ${verifiedRecipientHash ?? null}
    returning token_hash`;
  if (rows.length !== 1) throw new InvitationUnavailable();
}

type ReviewReason = "weak_vouch" | "burst" | "risk_language";

export interface HeldMemberInvitation {
  id: string;
  inviterMemberId: string;
  relationship: "friend" | "coworker" | "roommate" | "family";
  durationMonths: number;
  depth: "met_once" | "somewhat" | "well";
  reviewReasons: readonly ReviewReason[];
  at: number;
}

export interface MemberInvitationReview extends HeldMemberInvitation {
  expiresAt: number;
}

export type MemberInvitationReviewDecision = "approve" | "deny";
export type MemberInvitationReviewStatus = "pending" | "approved" | "denied" | "released";

export function memberInvitationReviewId(key: string, app: AppId, inviterMemberId: string, requestId: string): string {
  const secret = requireKey(key);
  const inviter = requireIdentifier(inviterMemberId, "inviterMemberId");
  const reqId = requireIdentifier(requestId, "requestId");
  return `mir_${keyedHash(secret, JSON.stringify(["member_invitation_review", publicAppId(app), inviter, reqId])).slice(0, 32)}`;
}

export const isMemberInvitationReviewId = (value: string): boolean =>
  typeof value === "string" && value.length === 36 && /^mir_[0-9a-f]{32}$/.test(value);

interface ReviewRow {
  id: string;
  inviter_member_id: string;
  relationship: HeldMemberInvitation["relationship"];
  duration_months: number;
  depth: HeldMemberInvitation["depth"];
  review_reasons: ReviewReason[];
  requested_at: Date;
  expires_at: Date;
}

function invitationReview(row: ReviewRow): MemberInvitationReview {
  return {
    id: row.id, inviterMemberId: row.inviter_member_id, relationship: row.relationship,
    durationMonths: row.duration_months, depth: row.depth, reviewReasons: row.review_reasons,
    at: row.requested_at.getTime(), expiresAt: row.expires_at.getTime(),
  };
}

/** Replaying the exact request id keeps its original evidence, expiry and decision. */
export async function holdMemberInvitation(tx: SQL, app: AppId, request: HeldMemberInvitation): Promise<void> {
  if (!request || !isMemberInvitationReviewId(request.id)) {
    throw new RangeError("request.id must be a valid member invitation review id");
  }
  const inviterMemberId = requireIdentifier(request.inviterMemberId, "request.inviterMemberId");
  if (!RELATIONSHIPS.has(request.relationship)) {
    throw new RangeError(`Invalid invitation relationship: ${String(request.relationship)}`);
  }
  const durationMonths = requireDurationMonths(request.durationMonths);
  if (!DEPTHS.has(request.depth)) {
    throw new RangeError(`Invalid invitation depth: ${String(request.depth)}`);
  }
  if (!Array.isArray(request.reviewReasons) || request.reviewReasons.length < 1 || request.reviewReasons.length > 3) {
    throw new RangeError("request.reviewReasons must contain 1 to 3 distinct valid reasons");
  }
  const seenReasons = new Set<ReviewReason>();
  for (const reason of request.reviewReasons) {
    if (!REVIEW_REASONS.has(reason) || seenReasons.has(reason)) {
      throw new RangeError(`Invalid or duplicate review reason: ${String(reason)}`);
    }
    seenReasons.add(reason);
  }
  const requestedDate = requireTimestamp(request.at, "request.at");
  const expiresDate = requireTimestamp(request.at + memberInviteWindowMs, "request.expiresAt");
  await tx`insert into platform.member_invitation_reviews
    (app_id, id, inviter_member_id, relationship, duration_months, depth, review_reasons, requested_at, expires_at)
    values (${app}, ${request.id}, ${inviterMemberId}, ${request.relationship}, ${durationMonths}, ${request.depth},
      ${tx.array(request.reviewReasons, "TEXT")}, ${requestedDate}, ${expiresDate})
    on conflict (app_id, id) do nothing`;
}

export async function listMemberInvitationReviews(tx: SQL, app: AppId, at: number): Promise<MemberInvitationReview[]> {
  const atDate = requireTimestamp(at, "at");
  const rows = await tx<ReviewRow[]>`select id, inviter_member_id, relationship, duration_months, depth, review_reasons, requested_at, expires_at
    from platform.member_invitation_reviews where app_id=${app} and state='pending' and requested_at<=${atDate} and expires_at>${atDate}
    order by requested_at, id limit 100`;
  return rows.map(invitationReview);
}

export async function decideMemberInvitationReview(tx: SQL, app: AppId, id: string, decision: MemberInvitationReviewDecision, reviewer: string, at: number): Promise<boolean> {
  if (decision !== "approve" && decision !== "deny") {
    throw new RangeError(`Invalid review decision: ${String(decision)}`);
  }
  const cleanReviewer = requireIdentifier(reviewer, "reviewer");
  const atDate = requireTimestamp(at, "at");
  if (!isMemberInvitationReviewId(id)) return false;
  const rows = await tx`update platform.member_invitation_reviews
    set state=${decision === "approve" ? "approved" : "denied"}, reviewer_id=${cleanReviewer}, reviewed_at=${atDate}
    where app_id=${app} and id=${id} and state='pending' and requested_at<=${atDate} and expires_at>${atDate}
    returning id`;
  return rows.length === 1;
}

/** A member can see only the state of their own live request. */
export async function memberInvitationReviewStatus(tx: SQL, app: AppId, id: string, inviterMemberId: string, at: number): Promise<MemberInvitationReviewStatus | undefined> {
  const now = requireTimestamp(at, "at");
  if (!isMemberInvitationReviewId(id) || !isCleanIdentifier(inviterMemberId)) return;
  const [row] = await tx<{ state: MemberInvitationReviewStatus }[]>`select state from platform.member_invitation_reviews
    where app_id=${app} and id=${id} and inviter_member_id=${inviterMemberId} and requested_at<=${now} and expires_at>${now}`;
  return row?.state;
}

export async function findApprovedMemberInvitationReview(tx: SQL, app: AppId, id: string, inviterMemberId: string, at: number): Promise<MemberInvitationReview | undefined> {
  const atDate = requireTimestamp(at, "at");
  if (!isMemberInvitationReviewId(id) || !isCleanIdentifier(inviterMemberId)) return;
  const [row] = await tx<ReviewRow[]>`select id, inviter_member_id, relationship, duration_months, depth, review_reasons, requested_at, expires_at
    from platform.member_invitation_reviews where app_id=${app} and id=${id} and inviter_member_id=${inviterMemberId}
      and state='approved' and reviewed_at<=${atDate} and expires_at>${atDate}`;
  if (row) return invitationReview(row);
}

/** Release inside the same transaction that writes the link. A failed write keeps the approval usable. */
export async function releaseMemberInvitationReview(tx: SQL, app: AppId, id: string, inviterMemberId: string, at: number): Promise<MemberInvitationReview> {
  const atDate = requireTimestamp(at, "at");
  if (!isMemberInvitationReviewId(id) || !isCleanIdentifier(inviterMemberId)) {
    throw new InvitationUnavailable();
  }
  const [row] = await tx<ReviewRow[]>`update platform.member_invitation_reviews set state='released', released_at=${atDate}
    where app_id=${app} and id=${id} and inviter_member_id=${inviterMemberId} and state='approved' and reviewed_at<=${atDate} and expires_at>${atDate}
    returning id, inviter_member_id, relationship, duration_months, depth, review_reasons, requested_at, expires_at`;
  if (!row) throw new InvitationUnavailable();
  return invitationReview(row);
}

export async function purgeExpiredMemberInvitationReviews(tx: SQL, app: AppId, at: number): Promise<void> {
  const atDate = requireTimestamp(at, "at");
  await tx`delete from platform.member_invitation_reviews where app_id=${app} and expires_at<=${atDate}`;
}
