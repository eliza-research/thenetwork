import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-publicmembership-invalid-joinedat", () => {
  test("platform-publicmembership-invalid-joinedat", () => {
    const m = { state: "active", joinedAt: Number.NaN, firstName: "A" } as never;
    expect(publicMembership(m)?.joinedAt).toBeNull();
  });
});
