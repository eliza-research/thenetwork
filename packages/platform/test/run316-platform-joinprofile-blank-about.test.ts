import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-joinprofile-blank-about", () => {
  test("platform-joinprofile-blank-about", () => {
    expect(joinProfileText({ about: "   ", neighborhood: "Mission", zip: "94110" })).toBeUndefined();
    expect(joinProfileText({ about: " hi ", zip: "9411" })).toBe("hi");
  });
});
