import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { memberInviteWindowMs } from "../../core/src/generated/memberInvitation.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { staffUser } from "../../../apps/observatory/src/staff.ts";
import type { StaffRole, StaffUser } from "../../../apps/observatory/src/types.ts";
import type { AppId } from "../../platform/src/apps.ts";
import {
  holdMemberInvitation,
  memberInvitationReviewId,
  memberInvitationReviewStatus,
  type HeldMemberInvitation,
  type MemberInvitationReviewDecision,
} from "../../platform/src/invite-links.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { staffDecideInvitationReview, staffInvitationReviewQueue } from "../service/invitation-review.ts";

describe.skipIf(!pgAvailable)("staff invitation review hardening (Postgres)", () => {
  const app: AppId = "friends";
  const inviter = "friends_inviter_hardening";
  const at = Date.UTC(2026, 10, 18, 12, 0, 0);
  const reviewer = staffUser("reviewer@example.test", [{ role: "reviewer", app }], "sso");
  const globalReviewer = staffUser("global.reviewer@example.test", [{ role: "reviewer", app: "*" }], "sso");
  let url = "";
  let sql: SQL;

  function scoped<T>(scope: string, work: (tx: SQL) => Promise<T>): Promise<T> {
    return sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', ${scope}, true)`;
      return work(tx);
    });
  }

  function makeHeld(tag: string): HeldMemberInvitation {
    return {
      id: memberInvitationReviewId("invitation-review-hardening", app, inviter, tag),
      inviterMemberId: inviter,
      relationship: "friend",
      durationMonths: 6,
      depth: "well",
      reviewReasons: ["weak_vouch"],
      at,
    };
  }

  beforeAll(async () => {
    url = await migratedDb("invitation_review_hardening");
    sql = new SQL(url);
    await scoped(app, tx => tx`insert into network.members (id, name, home_city) values (${inviter}, 'Inviter', 'nyc')`);
  }, 120_000);

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  }, 60_000);

  test("staffDecideInvitationReview rejects non-canonical runtime decisions without silently denying pending held invitations or crashing PostgreSQL JSONB on NUL bytes", async () => {
    const held = makeHeld("runtime-decision-guard");
    await scoped(app, tx => holdMemberInvitation(tx, app, held));

    await scoped(app, async tx => {
      for (const badDecision of ["approved", "rejected", "deny\u0000", "", undefined] as unknown as MemberInvitationReviewDecision[]) {
        expect(await staffDecideInvitationReview(tx, app, held.id, badDecision, reviewer, at)).toBe("unavailable");
      }
      expect(await staffDecideInvitationReview(tx, app, undefined as unknown as string, "approve", reviewer, at)).toBe("unavailable");
      expect(await memberInvitationReviewStatus(tx, app, held.id, inviter, at)).toBe("pending");
    });

    const prematureAudits = await sql`select count(*)::int as n from network.staff_audit where target_id = ${held.id}`;
    expect(prematureAudits[0]?.n).toBe(0);

    expect(await scoped(app, tx => staffDecideInvitationReview(tx, app, held.id, "approve", reviewer, at))).toBe("decided");
    expect(await scoped(app, tx => memberInvitationReviewStatus(tx, app, held.id, inviter, at))).toBe("approved");
  });

  test("staffInvitationReviewQueue and staffDecideInvitationReview reject non-AppId values even for wildcard staff grants without PostgreSQL 22021 crashes or bogus audit rows", async () => {
    const held = makeHeld("invalid-appid-guard");
    await scoped(app, tx => holdMemberInvitation(tx, app, held));
    const [beforeCount] = await sql<{ n: number }[]>`select count(*)::int as n from network.staff_audit`;

    await scoped(app, async tx => {
      for (const badApp of ["", "unknown-app", "friends\u0000"] as unknown as AppId[]) {
        expect(await staffInvitationReviewQueue(tx, badApp, globalReviewer, at)).toBeUndefined();
        expect(await staffDecideInvitationReview(tx, badApp, held.id, "approve", globalReviewer, at)).toBe("forbidden");
      }
      expect(await memberInvitationReviewStatus(tx, app, held.id, inviter, at)).toBe("pending");
    });

    const [afterCount] = await sql<{ n: number }[]>`select count(*)::int as n from network.staff_audit`;
    expect(afterCount?.n).toBe(beforeCount?.n);
  });

  test("staffInvitationReviewQueue and staffDecideInvitationReview reject blank, control-byte, or malformed StaffUser actors and sanitize non-canonical role grants without PostgreSQL 22021 crashes", async () => {
    const held = makeHeld("actor-and-role-hygiene");
    await scoped(app, tx => holdMemberInvitation(tx, app, held));

    const [beforeAudits] = await sql<{ n: number }[]>`select count(*)::int as n from network.staff_audit`;
    const sparseRoles = new Array<StaffRole>(1);
    const sparseGrants = new Array<NonNullable<StaffUser["grants"]>[number]>(1);
    const badUsers: StaffUser[] = [
      { ...reviewer, id: "" },
      { ...reviewer, id: "   " },
      { ...reviewer, id: ` ${reviewer.id} ` },
      { ...reviewer, id: `${reviewer.id}\u0000` },
      { ...reviewer, id: "reviewer\n@example.test" },
      { ...reviewer, grants: [null as unknown as NonNullable<StaffUser["grants"]>[number]] },
      { ...reviewer, grants: [{ role: "reviewer" } as unknown as NonNullable<StaffUser["grants"]>[number]] },
      { ...reviewer, grants: [{ app } as unknown as NonNullable<StaffUser["grants"]>[number]] },
      { ...reviewer, grants: sparseGrants },
      { ...reviewer, roles: [null as unknown as StaffRole], grants: undefined as unknown as StaffUser["grants"] },
      { ...reviewer, roles: [null as unknown as StaffRole] },
      { ...reviewer, roles: sparseRoles },
    ];

    await scoped(app, async tx => {
      for (const badUser of badUsers) {
        expect(await staffInvitationReviewQueue(tx, app, badUser, at)).toBeUndefined();
        expect(await staffDecideInvitationReview(tx, app, held.id, "approve", badUser, at)).toBe("forbidden");
      }
      expect(await memberInvitationReviewStatus(tx, app, held.id, inviter, at)).toBe("pending");
    });

    const [afterRejectedAudits] = await sql<{ n: number }[]>`select count(*)::int as n from network.staff_audit`;
    expect(afterRejectedAudits?.n).toBe(beforeAudits?.n);

    const extraRoleUser: StaffUser = {
      id: "clean.reviewer@example.test",
      via: "sso",
      roles: ["reviewer", "custom\u0000" as StaffRole],
      grants: [
        { role: "reviewer", app },
        { role: "custom\u0000" as StaffRole, app },
      ],
    };

    const queue = await scoped(app, tx => staffInvitationReviewQueue(tx, app, extraRoleUser, at));
    expect(queue?.some(item => item.id === held.id)).toBe(true);
    expect(await scoped(app, tx => staffDecideInvitationReview(tx, app, held.id, "deny", extraRoleUser, at))).toBe("decided");
    expect(await scoped(app, tx => memberInvitationReviewStatus(tx, app, held.id, inviter, at))).toBe("denied");

    const audits = await sql<{ roles: string[] }[]>`select roles from network.staff_audit
      where actor = ${extraRoleUser.id} order by id`;
    expect(audits).toEqual([{ roles: ["reviewer"] }, { roles: ["reviewer"] }]);
  });

  test("staffInvitationReviewQueue and staffDecideInvitationReview validate safe-integer PostgreSQL timestamp bounds before executing queries or writing audit rows", async () => {
    const held = makeHeld("clock-bounds");
    await scoped(app, tx => holdMemberInvitation(tx, app, held));
    const [beforeCount] = await sql<{ n: number }[]>`select count(*)::int as n from network.staff_audit`;

    for (const badAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5, 253_402_300_800_000]) {
      await expect(scoped(app, tx => staffInvitationReviewQueue(tx, app, reviewer, badAt))).rejects.toThrow(RangeError);
      await expect(scoped(app, tx => staffDecideInvitationReview(tx, app, held.id, "approve", reviewer, badAt))).rejects.toThrow(
        RangeError,
      );
    }

    expect(await scoped(app, tx => memberInvitationReviewStatus(tx, app, held.id, inviter, at))).toBe("pending");
    const [afterCount] = await sql<{ n: number }[]>`select count(*)::int as n from network.staff_audit`;
    expect(afterCount?.n).toBe(beforeCount?.n);

    const listed = await scoped(app, tx => staffInvitationReviewQueue(tx, app, reviewer, at));
    expect(listed?.find(item => item.id === held.id)).toEqual({ ...held, expiresAt: at + memberInviteWindowMs });
  });
});
