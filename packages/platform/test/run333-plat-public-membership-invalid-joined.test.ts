import { describe, expect, test } from "vitest";
import { publicMembership } from "../src/accounts.ts";

describe("plat-public-membership-invalid-joined", () => {
  test("plat-public-membership-invalid-joined", () => {
    expect(publicMembership({ state: "active", joinedAt: Number.NaN, firstName: "Sam" } as never)?.joinedAt).toBeNull();
    expect(publicMembership({ state: "active", joinedAt: 0, firstName: "Sam" } as never)?.joinedAt).toBe("1970-01-01T00:00:00.000Z");
  });
});
