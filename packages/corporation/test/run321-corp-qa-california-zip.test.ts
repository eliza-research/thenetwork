import { describe, expect, test } from "vitest";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

describe("corp-qa-california-zip", () => {
  test("corp-qa-california-zip", () => {
    const loop = new BountiedAdultQaLoop({ engine: {} as never });
    const tester = { testerId: "t1", city: "Fresno, CA 93701", ageEvidence: { statedAge: 30 }, payoutRail: "stripe_connect_express", ytdPaidUsdCents: 0, w9OnFile: false, caAb5W2AgencyEnrolled: false, bountyUsdCents: 100 } as never;
    expect(loop.recruitAdultTester(tester)).toMatchObject({ ok: false, code: "CA_AB5_W2_AGENCY_REQUIRED" });
    expect(loop.recruitAdultTester({ ...(tester as object), testerId: "t2", city: "Austin, TX 73301" } as never).ok).toBe(true);
  });
});
