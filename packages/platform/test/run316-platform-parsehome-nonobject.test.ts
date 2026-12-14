import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-parsehome-nonobject", () => {
  test("platform-parsehome-nonobject", () => {
    expect(parseHome(null as never)).toBeUndefined();
    expect(parseHome([] as never)).toBeUndefined();
  });
});
