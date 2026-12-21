import { describe, expect, test } from "vitest";
import { BoundedHomeHelpConsent } from "../src/bounded-home-help-consent.ts";
import type { HomeHelpReviewPlan } from "../src/bounded-help.ts";
import type { SQL } from "@thenetwork/core/runtime/postgres";

const PLAN_ID = "11111111-1111-4111-8111-111111111111";
const NOTICE_ID = "22222222-2222-4222-8222-222222222222";

function makePlan(helperIds: string[], approvalAt = 1000): HomeHelpReviewPlan {
  return {
    app: "friendship",
    id: PLAN_ID,
    revision: 1,
    requesterId: "req-1",
    helperIds,
    phase: "Approved",
    draft: {
      task: "Carry groceries",
      area: "Mission",
      effortMinutes: 20,
      startsAt: 10_000,
      endsAt: 12_000,
      expiresAt: 15_000,
    },
    approval: { at: approvalAt, reviewer: "staff:1", note: "ok" },
  } as unknown as HomeHelpReviewPlan;
}

describe("BoundedHomeHelpConsent hardening", () => {
  test("recordSent fails closed when clock now() returns NaN even if acceptedAt is finite", async () => {
    const plan = makePlan(["h-1"], 1000);
    const tx = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join(" ");
        if (q.includes("select plan_id,revision")) return [{ plan_id: PLAN_ID, revision: 1 }];
        if (q.includes("select helper_ids")) return [{ helper_ids: ["h-1"] }];
        return [];
      },
      { array: (xs: unknown[]) => xs },
    ) as unknown as SQL;

    const consent = new BoundedHomeHelpConsent(
      { currentApproval: async () => plan },
      async () => true,
      () => Number.NaN,
    );

    expect(
      await consent.recordSent(tx, {
        app: "friendship",
        id: PLAN_ID,
        revision: 1,
        recipientId: "req-1",
        noticeId: NOTICE_ID,
        acceptedAt: 2000,
      }),
    ).toBe(false);
  });

  test("respond fails closed on non-integer clock or Invalid Date sent_at without throwing RangeError", async () => {
    const plan = makePlan(["h-1"], 1000);
    const rows = [
      { recipient_id: "req-1", notice_id: NOTICE_ID, phase: "Sent", sent_at: new Date(Number.NaN), answered_at: null },
      { recipient_id: "h-1", notice_id: "33333333-3333-4333-8333-333333333333", phase: "Pending", sent_at: null, answered_at: null },
    ];
    const tx = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join(" ");
        if (q.includes("select recipient_id from")) return [{ recipient_id: "req-1" }];
        if (q.includes("select helper_ids")) return [{ helper_ids: ["h-1"] }];
        if (q.includes("select recipient_id,notice_id")) return rows;
        return [];
      },
      { array: (xs: unknown[]) => xs },
    ) as unknown as SQL;

    const consent = new BoundedHomeHelpConsent(
      { currentApproval: async () => plan },
      async () => true,
      () => 5000,
    );

    expect(
      await consent.respond(tx, {
        app: "friendship",
        id: PLAN_ID,
        revision: 1,
        actor: { memberId: "req-1", e164: "+14155550100" },
        decision: "accept",
      }),
    ).toBeUndefined();
  });

  test("stage deduplicates repeated helper IDs and currentConsent matches unique participant count", async () => {
    const plan = makePlan(["h-1", "h-1"], 1000);
    let insertedIds: string[] = [];
    const tx = Object.assign(
      async (strings: TemplateStringsArray, ...vals: unknown[]) => {
        const q = strings.join(" ");
        if (q.includes("select helper_ids")) return [{ helper_ids: ["h-1", "h-1"] }];
        if (q.includes("select recipient_id,notice_id")) {
          return insertedIds.map((id, i) => ({
            recipient_id: id,
            notice_id: `22222222-2222-4222-8222-22222222222${i}`,
            phase: "Accepted",
            sent_at: new Date(2000),
            answered_at: new Date(3000),
          }));
        }
        if (q.includes("insert into network.bounded_home_help_consent")) {
          insertedIds = vals[4] as string[];
          return [];
        }
        return [];
      },
      { array: (xs: unknown[]) => xs },
    ) as unknown as SQL;

    const consent = new BoundedHomeHelpConsent(
      { currentApproval: async () => plan },
      async () => true,
      () => 5000,
    );

    expect(await consent.stage(tx, { app: "friendship", id: PLAN_ID, revision: 1 })).toBe(true);
    expect(insertedIds).toEqual(["req-1", "h-1"]);
    expect(await consent.currentConsent(tx, { app: "friendship", id: PLAN_ID, revision: 1 })).toBe(plan);
  });
});
