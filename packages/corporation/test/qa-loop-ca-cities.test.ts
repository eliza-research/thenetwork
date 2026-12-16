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

describe("QA loop bare California city names", () => {
  test("a bare major California city name still routes through AB5 agency checks", () => {
    const loop = makeLoop();
    for (const [i, city] of ["Sacramento", "Fresno", "Long Beach", "Bakersfield", "Riverside", "Stockton", "Irvine", "Santa Ana", "Anaheim"].entries()) {
      const res = loop.recruitAdultTester(tester(`ca_${i}`, city));
      expect(res.ok, city).toBe(false);
      if (!res.ok) expect(res.code).toBe("CA_AB5_W2_AGENCY_REQUIRED");
    }
    expect(loop.recruitAdultTester(tester("nyc_1", "nyc")).ok).toBe(true);
  });
});
