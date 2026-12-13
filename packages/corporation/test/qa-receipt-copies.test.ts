import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

describe("bountied QA receipt copies", () => {
  test("mutating handed-out receipts does not rewrite stored gate evidence", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0));
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const qa = new BountiedAdultQaLoop({ clock, ageAuthority, engine });
    expect(
      qa.recruitAdultTester({
        testerId: "qa_copy_1",
        city: "nyc",
        ageEvidence: { personId: "qa_copy_1", birthDate: "1990-06-12" },
        payoutRail: "stripe_connect_express",
        ytdPaidUsdCents: 0,
        w9OnFile: true,
        caAb5W2AgencyEnrolled: false,
        bountyUsdCents: 7500,
      }).ok,
    ).toBe(true);

    const submitted = qa.submitSpecQaReceipt("prop_copy", {
      receiptId: "rcpt_copy_1",
      testerId: "qa_copy_1",
      storyId: "story-1",
      specQaPassed: false,
      browserAgentTraceDigest: "sha256:trace_copy",
      defects: [
        { defectId: "DEF-COPY", severity: "critical", category: "safety", summary: "blocked", storyId: "story-1" },
      ],
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;

    (submitted.receipt as { specQaPassed: boolean }).specQaPassed = true;
    (submitted.receipt.defects[0] as { severity: string }).severity = "minor";
    const listed = qa.getReceipts("prop_copy");
    (listed[0] as { specQaPassed: boolean }).specQaPassed = true;
    (listed[0]!.defects[0] as { severity: string }).severity = "minor";

    const stored = qa.getReceipts("prop_copy");
    expect(stored[0]!.specQaPassed).toBe(false);
    expect(stored[0]!.defects[0]!.severity).toBe("critical");
  });
});
