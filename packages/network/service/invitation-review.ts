import type { SQL } from "../../core/src/runtime/postgres.ts";
import { allowed, rolesFor } from "../../../apps/observatory/src/staff.ts";
import { STAFF_ROLES, type StaffRole, type StaffUser } from "../../../apps/observatory/src/types.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import {
  decideMemberInvitationReview, isMemberInvitationReviewId, listMemberInvitationReviews,
  type MemberInvitationReview, type MemberInvitationReviewDecision,
} from "../../platform/src/invite-links.ts";

const reviewers: readonly StaffRole[] = ["reviewer", "safety"];
const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const MAX_TIMESTAMP_MS = 253_402_300_799_999;

function assertValidTimestamp(at: number): void {
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || at > MAX_TIMESTAMP_MS) {
    throw new RangeError(`invitation review: invalid timestamp ${String(at)}`);
  }
}

function validRoleList(roles: unknown): roles is StaffRole[] {
  if (!Array.isArray(roles)) return false;
  for (let i = 0; i < roles.length; i++) {
    if (!(i in roles) || typeof roles[i] !== "string") return false;
  }
  return true;
}

function validGrantList(grants: unknown): boolean {
  if (grants === undefined) return true;
  if (!Array.isArray(grants)) return false;
  for (let i = 0; i < grants.length; i++) {
    if (!(i in grants)) return false;
    const entry = grants[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const grant = entry as { role?: unknown; app?: unknown };
    if (typeof grant.role !== "string" || typeof grant.app !== "string") return false;
  }
  return true;
}

function validStaffActor(user: StaffUser): boolean {
  if (!user || typeof user !== "object" || Array.isArray(user)) return false;
  if (!validRoleList(user.roles) || !validGrantList(user.grants)) return false;
  return (
    typeof user.id === "string" &&
    user.id.length > 0 &&
    user.id.trim() === user.id &&
    !CONTROL_OR_SURROGATE.test(user.id)
  );
}

function canonicalAuditRoles(user: StaffUser, app: AppId): StaffRole[] {
  return [...rolesFor(user, app, "real")].filter((role): role is StaffRole => STAFF_ROLES.includes(role));
}

function validDecision(decision: unknown): decision is MemberInvitationReviewDecision {
  return decision === "approve" || decision === "deny";
}

/** Call within the app-scoped transaction. Evidence leaves it only after a durable read audit. */
export async function staffInvitationReviewQueue(tx: SQL, app: AppId, user: StaffUser, at: number): Promise<MemberInvitationReview[] | undefined> {
  assertValidTimestamp(at);
  if (!isAppId(app) || !validStaffActor(user) || !allowed(user, reviewers, app, "real")) return;
  const roles = canonicalAuditRoles(user, app);
  await tx`insert into network.staff_audit (at, actor, roles, action, mode, ok, app_id)
    values (${new Date(at)}, ${user.id}, ${tx.array(roles, "TEXT")}, 'read_member_invitation_reviews', 'real', true, ${app})`;
  return listMemberInvitationReviews(tx, app, at);
}

/** An append-only audit and an exact pending decision commit together. This function never sends. */
export async function staffDecideInvitationReview(
  tx: SQL, app: AppId, id: string, decision: MemberInvitationReviewDecision, user: StaffUser, at: number,
): Promise<"decided" | "unavailable" | "forbidden"> {
  assertValidTimestamp(at);
  if (!isAppId(app) || !validStaffActor(user) || !allowed(user, reviewers, app, "real")) return "forbidden";
  if (typeof id !== "string" || !isMemberInvitationReviewId(id) || !validDecision(decision)) return "unavailable";
  const changed = await decideMemberInvitationReview(tx, app, id, decision, user.id, at);
  const roles = canonicalAuditRoles(user, app);
  await tx`insert into network.staff_audit (at, actor, roles, action, target_type, target_id, mode, ok, detail, app_id)
    values (${new Date(at)}, ${user.id}, ${tx.array(roles, "TEXT")}, 'decide_member_invitation_review', 'case', ${id}, 'real',
      ${changed}, ${{ decision }}::jsonb, ${app})`;
  return changed ? "decided" : "unavailable";
}
