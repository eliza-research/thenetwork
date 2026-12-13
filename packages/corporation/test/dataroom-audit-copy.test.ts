import { describe, expect, test } from "vitest";
import { ApprovedDocumentDataRoomCopilot } from "../src/video-outreach.ts";

describe("data-room audit log copies", () => {
  test("mutating the returned log does not rewrite the stored trail", () => {
    const copilot = new ApprovedDocumentDataRoomCopilot();
    copilot.query({
      docId: "doc1", op: "DataRoomRead", offeringMode: "OutreachInvestor506b",
      relationship: "PreExistingWarm", accreditedVerified: true,
      requesterId: "r1", requesterAge: 30,
    } as never);
    const log = copilot.getAuditLog() as { allowed: boolean }[];
    expect(log).toHaveLength(1);
    log[0]!.allowed = true;
    log.length = 0;
    const fresh = copilot.getAuditLog();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.allowed).toBe(false);
  });
});
