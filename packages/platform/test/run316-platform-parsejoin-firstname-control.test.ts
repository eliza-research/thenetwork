import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-parsejoin-firstname-control", () => {
  test("platform-parsejoin-firstname-control", () => {
    const body = { firstName: "A\nB", age: 30, consent: { sms: true, version: "v1" } };
    expect(parseJoin(body)).toBeUndefined();
  });
});
