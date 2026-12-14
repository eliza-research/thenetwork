import { describe, expect, test } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";

describe("platform-seed-issuedat-nan", () => {
  test("platform-seed-issuedat-nan", () => {
    const s = new SeedInvitations("secret", () => Number.NaN);
    const tx = (() => { throw new Error("tx must not run"); }) as never;
    expect(await s.issue(tx, { app: "slop", issuerId: "staff", requestId: "r1", entries: [] })).toEqual({ kind: "unavailable" });
  });
});
