import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-startnumberchange-blank-number", () => {
  test("platform-startnumberchange-blank-number", () => {
    const a = new Accounts({} as never, { hashKey: "k", apps: (() => ({})) as never });
    let sent = false;
    const r = await a.startNumberChange({} as never, { e164: "+12125550101", personId: "p1" }, "  ", true, async () => { sent = true; return true; });
    expect(r).toEqual({ ok: false, error: "review" });
    expect(sent).toBe(false);
  });
});
