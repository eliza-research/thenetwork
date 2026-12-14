import { describe, expect, test } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";

describe("plat-seed-invitations-blank-secret", () => {
  test("plat-seed-invitations-blank-secret", () => {
    expect(() => new SeedInvitations(" ", () => 0)).toThrow(RangeError);
    expect(new SeedInvitations("secret", () => 0)).toBeInstanceOf(SeedInvitations);
  });
});
