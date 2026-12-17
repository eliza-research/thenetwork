import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

const START_MS = Date.parse("2026-12-01T12:00:00Z");
function makeLoop() {
  const clock = new SimClock(START_MS);
  const ageAuthority = new AgeAuthority({ clock });
  const engine = new SelfEvolutionEngine({ clock, ageAuthority });
  return new BountiedAdultQaLoop({ clock, ageAuthority, engine });
}
const tester = (id: string, city: string) => ({
  testerId: id, city,
  ageEvidence: { personId: id, birthDate: "1991-08-20" },
  payoutRail: "stripe_connect_express" as const,
  ytdPaidUsdCents: 0, w9OnFile: true, caAb5W2AgencyEnrolled: false, bountyUsdCents: 7500,
});

describe("QA loop California spellings and required stories", () => {
  test("California spellings cannot evade AB5 agency routing", () => {
    const loop = makeLoop();
    for (const [i, city] of ["San Francisco, CA", "San Francisco CA", "San  Francisco", "S.F.", "Los Angeles, California", "Fresno, CA"].entries()) {
      const res = loop.recruitAdultTester(tester(`ca_${i}`, city));
      expect(res.ok, city).toBe(false);
      if (!res.ok) expect(res.code).toBe("CA_AB5_W2_AGENCY_REQUIRED");
    }
    expect(loop.recruitAdultTester(tester("nyc_1", "nyc")).ok).toBe(true);
  });

  test("an empty required-story list cannot pass the gate", () => {
    const loop = makeLoop();
    expect(loop.recruitAdultTester(tester("nyc_1", "nyc")).ok).toBe(true);
    expect(loop.submitSpecQaReceipt("prop_1", {
      receiptId: "rcpt_1", testerId: "nyc_1", storyId: "story-1",
      specQaPassed: true, browserAgentTraceDigest: "sha256:trace", defects: [],
    }).ok).toBe(true);
    for (const required of [[], [" "]] as const) {
      const res = loop.verifyAndRecordQaGate("prop_1", required);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("QA_RECEIPTS_INCOMPLETE");
    }
  });
});
