import type { SQL } from "@thenetwork/core/runtime/postgres";
import { allowed, rolesFor } from "@thenetwork/platform/staff";
import type { StaffRole, StaffUser } from "@thenetwork/platform/staff-types";
import type { AppId } from "@thenetwork/platform/apps";
import {
  decideMemberInvitationReview, isMemberInvitationReviewId, listMemberInvitationReviews,
  type MemberInvitationReview, type MemberInvitationReviewDecision,
} from "@thenetwork/platform/invite-links";

const reviewers: readonly StaffRole[] = ["reviewer", "safety"];

/** Call within the app-scoped transaction. Evidence leaves it only after a durable read audit. */
export async function staffInvitationReviewQueue(tx: SQL, app: AppId, user: StaffUser, at: number): Promise<MemberInvitationReview[] | undefined> {
  if (!allowed(user, reviewers, app, "real")) return;
  const roles = [...rolesFor(user, app, "real")];
  const queue = await listMemberInvitationReviews(tx, app, at);
  await tx`insert into network.staff_audit (at, actor, roles, action, mode, ok, app_id)
    values (${new Date(at)}, ${user.id}, ${tx.array(roles, "TEXT")}, 'read_member_invitation_reviews', 'real', true, ${app})`;
  return queue;
}

/** An append-only audit and an exact pending decision commit together. This function never sends. */
export async function staffDecideInvitationReview(
  tx: SQL, app: AppId, id: string, decision: MemberInvitationReviewDecision, user: StaffUser, at: number,
): Promise<"decided" | "unavailable" | "forbidden"> {
  if (!allowed(user, reviewers, app, "real")) return "forbidden";
  if (!isMemberInvitationReviewId(id)) return "unavailable";
  const changed = await decideMemberInvitationReview(tx, app, id, decision, user.id, at);
  const roles = [...rolesFor(user, app, "real")];
  await tx`insert into network.staff_audit (at, actor, roles, action, target_type, target_id, mode, ok, detail, app_id)
    values (${new Date(at)}, ${user.id}, ${tx.array(roles, "TEXT")}, 'decide_member_invitation_review', 'case', ${id}, 'real',
      ${changed}, ${{ decision }}::jsonb, ${app})`;
  return changed ? "decided" : "unavailable";
}
