import { describe, expect, it } from "vitest";
import { seedInvitationBatch } from "../service/seed-invitation-route.ts";

describe("seed invitation batch id", () => {
  it("reads an uppercase UUID batch id as the same batch, in canonical lowercase", () => {
    const batch = seedInvitationBatch({
      batchId: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
      invitations: [{ phone: "+12125550142", city: "nyc", vouch: "known to staff" }],
    });
    expect(batch?.requestId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(batch?.entries).toHaveLength(1);
  });
});
