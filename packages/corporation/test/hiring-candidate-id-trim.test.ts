import { describe, expect, test } from "vitest";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
describe("hiring candidate id trimming", () => {
  test("padded deliver is found and opted out unpadded", () => {
    const engine = new HiringComplianceEngine();
    const notice = engine.deliverCandidateAedtNotice({ candidateId: " cand_1 ", candidateAge: 29, senderBrand: "BrandNetworkTalent", jurisdiction: "nyc" });
    expect(notice.ok).toBe(true);
    if (notice.ok) expect(notice.notice.candidateId).toBe("cand_1");
    expect(engine.getCandidateNotice("cand_1")?.candidateId).toBe("cand_1");
    expect(engine.requestHumanAlternative(" cand_1 ").ok).toBe(true);
  });
});
