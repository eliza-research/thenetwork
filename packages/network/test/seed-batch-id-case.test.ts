import { describe, expect, test } from "vitest";
import { seedInvitationBatch } from "../service/seed-invitation-route.ts";

const invitations = [{ phone: "212-555-0101", city: "nyc", vouch: "known to staff" }];

describe("seedInvitationBatch batch id", () => {
  test("an upper-case batch id is the same batch as its lower-case spelling", () => {
    const lower = seedInvitationBatch({ batchId: "123e4567-e89b-12d3-a456-426614174000", invitations });
    const upper = seedInvitationBatch({ batchId: "123E4567-E89B-12D3-A456-426614174000", invitations });
    expect(lower?.requestId).toBe("123e4567-e89b-12d3-a456-426614174000");
    expect(upper).toEqual(lower);
  });

  test("a non-uuid batch id is still refused", () => {
    expect(seedInvitationBatch({ batchId: "not-a-batch", invitations })).toBeUndefined();
  });
});
