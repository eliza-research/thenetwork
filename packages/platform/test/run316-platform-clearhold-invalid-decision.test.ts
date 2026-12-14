import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-clearhold-invalid-decision", () => {
  test("platform-clearhold-invalid-decision", () => {
    const a = new Accounts({} as never, { hashKey: "k", apps: (() => ({})) as never });
    await expect(a.clearHold("+12125550101", "same-owner" as never)).resolves.toBe(false);
  });
});
