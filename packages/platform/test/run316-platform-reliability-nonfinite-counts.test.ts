import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-reliability-nonfinite-counts", () => {
  test("platform-reliability-nonfinite-counts", () => {
    const a = new Accounts({} as never, { hashKey: "k", apps: (() => ({})) as never });
    await a.upsertMemberReliability({ personId: "p1", phoneHash: "h", strikes: Number.NaN, lateCancels4h: Number.POSITIVE_INFINITY, at: 1 });
    const r = await a.getMemberReliability("p1");
    expect(r?.strikes).toBe(0);
    expect(r?.lateCancels4h).toBe(0);
  });
});
