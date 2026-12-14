import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-consent-version-padded", () => {
  test("platform-consent-version-padded", () => {
    const app = { consent: { version: "v3", text: "Text me" } } as never;
    expect(consentMatches(app, { sms: true, version: " v3 " })).toBe(true);
  });
});
