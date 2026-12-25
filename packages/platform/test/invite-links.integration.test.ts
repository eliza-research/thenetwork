import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import type { AppId } from "../src/apps.ts";
import {
  consumeMemberInvitation,
  decideMemberInvitationReview,
  findApprovedMemberInvitationReview,
  findMemberInvitation,
  holdMemberInvitation,
  InvitationUnavailable,
  isMemberInvitationReviewId,
  listMemberInvitationReviews,
  memberInvitationHash,
  memberInvitationReviewId,
  memberInvitationReviewStatus,
  newMemberInvitation,
  purgeExpiredMemberInvitationReviews,
  releaseMemberInvitationReview,
  storeMemberInvitation,
  type HeldMemberInvitation,
  type MemberInvitationReviewDecision,
} from "../src/invite-links.ts";

describe("invite-links cryptographic and review contract hardening", () => {
  const app: AppId = "friendship";

  test("rejects empty or whitespace-only HMAC keys and malformed identifiers/tokens", () => {
    const valid = newMemberInvitation("strong-test-key", app);
    expect(() => newMemberInvitation("", app)).toThrow(RangeError);
    expect(() => newMemberInvitation("   \t\n", app)).toThrow(RangeError);
    expect(() => memberInvitationHash("", app, valid.token)).toThrow(RangeError);
    expect(() => memberInvitationHash("   ", app, valid.token)).toThrow(RangeError);
    expect(() => memberInvitationReviewId("", app, "m1", "req1")).toThrow(RangeError);
    expect(() => memberInvitationReviewId("strong-test-key", app, "", "req1")).toThrow(RangeError);
    expect(() => memberInvitationReviewId("strong-test-key", app, " m1 ", "req1")).toThrow(RangeError);
    expect(() => memberInvitationReviewId("strong-test-key", app, "m1", "  ")).toThrow(RangeError);
    expect(memberInvitationHash("strong-test-key", app, null as unknown as string)).toBeUndefined();
    expect(memberInvitationHash("strong-test-key", app, { toString: () => valid.token } as unknown as string)).toBeUndefined();
    expect(isMemberInvitationReviewId(null as unknown as string)).toBe(false);
    expect(
      isMemberInvitationReviewId({
        length: 36,
        toString: () => `mir_${"a".repeat(32)}`,
      } as unknown as string),
    ).toBe(false);
  });
});

describe.skipIf(!pgAvailable)("invite-links PostgreSQL state integrity", () => {
  const app: AppId = "friendship";
  const inviter = "invite_links_inviter";
  const invitee = "invite_links_invitee";
  const at = Date.UTC(2026, 10, 16);
  let url: string;
  let sql: SQL;

  function scoped<T>(work: (tx: SQL) => Promise<T>): Promise<T> {
    return sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', ${app}, true)`;
      return work(tx);
    });
  }

  function heldRequest(reqId: string): HeldMemberInvitation {
    return {
      id: memberInvitationReviewId("pg-test-key", app, inviter, reqId),
      inviterMemberId: inviter,
      relationship: "friend",
      durationMonths: 6,
      depth: "somewhat",
      reviewReasons: ["weak_vouch"],
      at,
    };
  }

  beforeAll(async () => {
    url = await migratedDb("invite_links_hardening");
    sql = new SQL(url);
    await scoped(tx => tx`insert into network.members (id, name, home_city) values (${inviter}, 'Inviter', 'nyc'), (${invitee}, 'Invitee', 'nyc')`);
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("decideMemberInvitationReview rejects invalid decisions and blank/padded reviewers without silently denying", async () => {
    const held = heldRequest("decision-guard");
    await scoped(tx => holdMemberInvitation(tx, app, held));

    await expect(
      scoped(tx => decideMemberInvitationReview(tx, app, held.id, "approved" as unknown as MemberInvitationReviewDecision, "rev@example.test", at + 1)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => decideMemberInvitationReview(tx, app, held.id, "approve", "", at + 1)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => decideMemberInvitationReview(tx, app, held.id, "approve", " rev@example.test ", at + 1)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => decideMemberInvitationReview(tx, app, held.id, "approve", "rev@example.test", Number.NaN)),
    ).rejects.toThrow(RangeError);

    // The pending review must remain untouched after rejected invalid decisions.
    expect(await scoped(tx => memberInvitationReviewStatus(tx, app, held.id, inviter, at + 2))).toBe("pending");
    expect(await scoped(tx => decideMemberInvitationReview(tx, app, held.id, "approve", "rev@example.test", at + 2))).toBe(true);
    expect(await scoped(tx => memberInvitationReviewStatus(tx, app, held.id, inviter, at + 3))).toBe("approved");
  });

  test("rejects non-safe-integer timestamps, inverted windows, and malformed review/invitation records", async () => {
    const issued = newMemberInvitation("pg-test-key", app);
    await expect(
      scoped(tx => storeMemberInvitation(tx, app, { tokenHash: issued.tokenHash, inviterMemberId: inviter }, "friend", Number.NaN)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => storeMemberInvitation(tx, app, { tokenHash: issued.tokenHash, inviterMemberId: inviter }, "friend", at, at)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => storeMemberInvitation(tx, app, { tokenHash: issued.tokenHash, inviterMemberId: inviter }, "stranger", at)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => storeMemberInvitation(tx, app, { tokenHash: "", inviterMemberId: inviter }, "friend", at)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => storeMemberInvitation(tx, app, { tokenHash: "not-a-hex64-token", inviterMemberId: inviter }, "friend", at)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => storeMemberInvitation(tx, app, { tokenHash: issued.tokenHash, inviterMemberId: inviter }, "friend", at, undefined, { durationMonths: -1, depth: "well" })),
    ).rejects.toThrow(RangeError);

    const held = heldRequest("dup-reasons");
    await expect(
      scoped(tx => holdMemberInvitation(tx, app, { ...held, reviewReasons: ["weak_vouch", "weak_vouch"] })),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => holdMemberInvitation(tx, app, { ...held, id: "not-a-review-id" })),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => purgeExpiredMemberInvitationReviews(tx, app, Number.POSITIVE_INFINITY)),
    ).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => listMemberInvitationReviews(tx, app, Number.NaN)),
    ).rejects.toThrow(RangeError);
  });

  test("validates token hashes, recipient hashes, and timestamps on lookup, consume, and review lookups", async () => {
    const issued = newMemberInvitation("pg-test-key", app);
    const referral = { tokenHash: issued.tokenHash, inviterMemberId: inviter };
    await scoped(tx => storeMemberInvitation(tx, app, referral, "friend", at, at + 60_000));

    expect(await scoped(tx => findMemberInvitation(tx, app, "not-a-hash", at + 1))).toBeUndefined();
    await expect(scoped(tx => findMemberInvitation(tx, app, issued.tokenHash, Number.NaN))).rejects.toThrow(RangeError);
    await expect(
      scoped(tx => consumeMemberInvitation(tx, app, referral, invitee, at + 1, "not-a-64-hex-hash")),
    ).rejects.toThrow(InvitationUnavailable);
    await expect(
      scoped(tx => consumeMemberInvitation(tx, app, referral, " " + invitee, at + 1)),
    ).rejects.toThrow(InvitationUnavailable);
    await expect(
      scoped(tx => consumeMemberInvitation(tx, app, referral, invitee, Number.NaN)),
    ).rejects.toThrow(RangeError);

    expect(await scoped(tx => memberInvitationReviewStatus(tx, app, "bad-id", inviter, at))).toBeUndefined();
    expect(await scoped(tx => findApprovedMemberInvitationReview(tx, app, "bad-id", inviter, at))).toBeUndefined();
    await expect(scoped(tx => releaseMemberInvitationReview(tx, app, "bad-id", inviter, at))).rejects.toThrow(InvitationUnavailable);

    // Valid consumption still succeeds.
    await scoped(tx => consumeMemberInvitation(tx, app, referral, invitee, at + 10));
    expect(await scoped(tx => findMemberInvitation(tx, app, issued.tokenHash, at + 11))).toBeUndefined();
  });
});
