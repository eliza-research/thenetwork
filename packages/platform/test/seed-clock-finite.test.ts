import { describe, expect, it } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";
describe("seed invitation clock", () => {
  it("refuses issuance on a non-finite clock reading", async () => {
    const seed = new SeedInvitations("secret", () => Number.NaN);
    const result = await seed.issue((() => { throw new Error("tx must not run"); }) as never, {
      app: "ntwrk" as never, issuerId: "staff1", requestId: "req1",
      entries: [{ e164: "+15551234567", homeCity: "nyc", vouchNote: "known" }],
    });
    expect(result.kind).toBe("unavailable");
  });
});
