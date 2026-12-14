import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-teenagefacts-nan-clock", () => {
  test("platform-teenagefacts-nan-clock", () => {
    const store = { teenAgeFacts: async () => ({ firstExact: true, lineType: null, createdAt: 0, apps: ["slop"] }) };
    const a = new Accounts(store as never, { hashKey: "k", now: () => Number.NaN, apps: (() => ({})) as never });
    const facts = await a.teenAgeFacts("p1");
    expect(facts.accountDays).toBe(0);
    facts.apps.push("peon" as never);
  });
});
