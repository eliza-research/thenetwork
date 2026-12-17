import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("ntwrk.work candidate notice identity", () => {
  it("a notice with no candidateId is refused and does not occupy the candidate slot", async () => {
    const engine = new HiringComplianceEngine({
      clock: new SimClock(Date.UTC(2026, 10, 2, 14, 0, 0)),
    });

    const blank = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/candidates/notice",
      body: { candidateAge: 30 },
    });
    expect(blank?.status).toBe(400);
    expect(blank?.body.ok).toBe(false);
    expect(blank?.body.code).toBe("CANDIDATE_ID_REQUIRED");
    expect(engine.getCandidateNotice("")).toBeUndefined();
    expect(engine.exportLl144BiasAuditBundle().candidateNoticeStats.totalNoticedAdults).toBe(0);

    const real = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/candidates/notice",
      body: { candidateId: "cand_1", candidateAge: 30 },
    });
    expect(real?.status).toBe(201);
    expect(engine.getCandidateNotice("cand_1")?.candidateId).toBe("cand_1");
  });
});
