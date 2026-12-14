import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

describe("corp-qa-duplicate-tester", () => {
  test("corp-qa-duplicate-tester", () => {
    const loop = new BountiedAdultQaLoop({ engine: new SelfEvolutionEngine() });
    const tester = { testerId: "t1", city: "Austin", ageEvidence: { birthDate: "1990-01-01" }, payoutRail: "stripe_connect_express", ytdPaidUsdCents: 0, w9OnFile: false, caAb5W2AgencyEnrolled: false, bountyUsdCents: 1000 } as never;
    expect(loop.recruitAdultTester(tester).ok).toBe(true);
    expect(loop.recruitAdultTester({ ...(tester as object), bountyUsdCents: 9000 } as never)).toMatchObject({ ok: false, code: "DUPLICATE_QA_TESTER" });
  });
});
