import { describe, expect, it } from "vitest";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { BoundedHomeHelp, type HomeHelpAuthority } from "../src/bounded-help.ts";

const PLAN_ID = "11111111-1111-4111-8111-111111111111";
const NOW = Date.UTC(2026, 11, 21, 19, 0, 0);

function makeAuthority(): HomeHelpAuthority {
  return {
    ownerEligible: async () => true,
    reviewerAuthorized: async () => true,
    rosterEligibility: async () => ({ everyoneEligible: true, singletonPreviouslyMet: true }),
  };
}

function makeStoredRow(overrides: Record<string, unknown> = {}) {
  return {
    app_id: "ntwrk",
    id: PLAN_ID,
    requester_id: "req-1",
    phase: "Approved",
    revision: 2,
    task: "move_furniture",
    area: "Mission",
    alternative: "hired_mover",
    effort_minutes: 60,
    starts_at: new Date(NOW + 3_600_000),
    ends_at: new Date(NOW + 7_200_000),
    expires_at: new Date(NOW + 86_400_000),
    helper_ids: ["helper-1"],
    approved_by: null,
    approved_at: null,
    ...overrides,
  };
}

describe("BoundedHomeHelp blank actor ID, revision bounds, and approval integrity guards", () => {
  it("rejects whitespace-only requesterId, staffId, helperIds, and non-integer revisions before querying SQL", async () => {
    let sqlCalls = 0;
    const fakeTx = (async () => {
      sqlCalls += 1;
      return [];
    }) as unknown as SQL;

    const svc = new BoundedHomeHelp(makeAuthority(), () => NOW);
    const validDraft = {
      task: "move_furniture",
      area: "Mission",
      alternative: "hired_mover",
      effortMinutes: 60,
      startsAt: NOW + 3_600_000,
      endsAt: NOW + 7_200_000,
      expiresAt: NOW + 86_400_000,
    };

    expect(await svc.submit(fakeTx, {
      app: "ntwrk", id: PLAN_ID, requesterId: "   ", draft: validDraft, detailsConfirmed: true, alternativeChecked: true,
    })).toBeUndefined();
    expect(await svc.readOwnerDraft(fakeTx, { app: "ntwrk", id: PLAN_ID, requesterId: "req-1", revision: 1.5 })).toBeUndefined();
    expect(await svc.revise(fakeTx, {
      app: "ntwrk", id: PLAN_ID, requesterId: "req-1", revision: Number.NaN, draft: validDraft, detailsConfirmed: true, alternativeChecked: true,
    })).toBeUndefined();
    expect(await svc.proposeRoster(fakeTx, { app: "ntwrk", id: PLAN_ID, revision: 0, helperIds: ["helper-1"] })).toBeUndefined();
    expect(await svc.listForReview(fakeTx, { app: "ntwrk", staffId: "   " })).toEqual([]);
    expect(await svc.approve(fakeTx, { app: "ntwrk", id: PLAN_ID, staffId: "   ", revision: 1, helperIds: ["helper-1"] })).toBeUndefined();
    expect(await svc.approve(fakeTx, { app: "ntwrk", id: PLAN_ID, staffId: "staff-1", revision: 1.2, helperIds: ["helper-1"] })).toBeUndefined();
    expect(await svc.currentApproval(fakeTx, { app: "ntwrk", id: PLAN_ID, revision: -1, helperIds: ["helper-1"] })).toBeUndefined();
    expect(await svc.close(fakeTx, { app: "ntwrk", id: PLAN_ID, revision: 1, actor: { kind: "reviewer", staffId: "   " } })).toBe(false);
    expect(await svc.close(fakeTx, { app: "ntwrk", id: PLAN_ID, revision: 1, actor: { kind: "owner", requesterId: "   " } })).toBe(false);
    expect(sqlCalls).toBe(0);
  });

  it("rejects whitespace-only helperIds inside exactRoster during proposeRoster", async () => {
    let lockCalls = 0;
    const fakeTx = (async (strings: TemplateStringsArray) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("select requester_id from network.bounded_home_help")) {
        return [{ requester_id: "req-1" }];
      }
      lockCalls += 1;
      return [];
    }) as unknown as SQL;

    const svc = new BoundedHomeHelp(makeAuthority(), () => NOW);
    expect(await svc.proposeRoster(fakeTx, {
      app: "ntwrk", id: PLAN_ID, revision: 1, helperIds: ["   "],
    })).toBeUndefined();
    expect(lockCalls).toBe(0);
  });

  it("decodePlan fails closed when an Approved row lacks valid approved_by or approved_at", async () => {
    const missingApprovalRow = makeStoredRow({ phase: "Approved", approved_by: null, approved_at: null });
    const blankApproverRow = makeStoredRow({ phase: "Approved", approved_by: "   ", approved_at: new Date(NOW) });
    const invalidDateRow = makeStoredRow({ phase: "Approved", approved_by: "staff-1", approved_at: new Date(Number.NaN) });

    const rows = [missingApprovalRow, blankApproverRow, invalidDateRow];
    const fakeTx = (async () => rows) as unknown as SQL;

    const svc = new BoundedHomeHelp(makeAuthority(), () => NOW);
    const listed = await svc.listForReview(fakeTx, { app: "ntwrk", staffId: "staff-1" });
    expect(listed).toEqual([]);
  });
});
