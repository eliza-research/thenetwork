import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-voip-negated-line-type", () => {
  test("platform-voip-negated-line-type", () => {
    expect(isVoipLineType("non_voip")).toBe(false);
    expect(isVoipLineType("not voip")).toBe(false);
    expect(isVoipLineType("non_fixed_voip")).toBe(true);
  });
});
