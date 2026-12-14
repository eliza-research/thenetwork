import { describe, expect, test } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";

describe("platform-seed-invite-nan-now", () => {
  test("platform-seed-invite-nan-now", () => {
    const s = new SeedInvitations("test-secret", () => NaN);
    const tx = (() => { throw new Error("tx must not run"); }) as never;
    await expect(s.issue(tx, { app: "slop", issuerId: "staff1", requestId: "req1", entries: [{ e164: "+12125550101", homeCity: "nyc", vouchNote: "known" }] })).resolves.toEqual({ kind: "unavailable" });
  });
});
