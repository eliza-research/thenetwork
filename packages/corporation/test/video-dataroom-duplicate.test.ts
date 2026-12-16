import { describe, expect, test } from "vitest";
import { ApprovedDocumentDataRoomCopilot } from "../src/video-outreach.ts";

const doc = (content: string) => ({
  docId: "investor-overview", title: "Investor overview",
  founderApproved: true, approvedBy: "Founder", content,
});

describe("data-room approved documents", () => {
  test("a second registration under the same id cannot replace the approved content", () => {
    const copilot = new ApprovedDocumentDataRoomCopilot();
    const first = copilot.registerApprovedDoc(doc("Approved overview of the spring round."));
    expect(first.ok).toBe(true);
    const second = copilot.registerApprovedDoc(doc("Different terms entirely for the round."));
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("DUPLICATE_DOC_ID");
    expect(copilot.listApprovedDocIds()).toEqual(["investor-overview"]);
    if (first.ok) expect(first.doc.content).toContain("Approved overview");
  });

  test("the audit log handed out is a copy", () => {
    const copilot = new ApprovedDocumentDataRoomCopilot();
    const log = copilot.getAuditLog() as { length: number };
    (log as unknown[]).push({ atMs: 0, docId: "x", op: "DataRoomRead", offeringMode: "y", allowed: true });
    expect(copilot.getAuditLog()).toHaveLength(0);
  });
});
