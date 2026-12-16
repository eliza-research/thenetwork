import { describe, expect, test } from "vitest";
import { stagedCalendarReceipt } from "./calendar.ts";

const receipt = {
  app: "friends", verificationPhase: 1,
  pagesRevision: "a".repeat(40), backendRevision: "b".repeat(40), privateReceiptSha256: "c".repeat(64),
  revealStatus: 200, requestStatus: 200, revealPostStatus: 405, requestExpiryStatus: 404, revealExpiryStatus: 404,
  invalidation: "reschedule", invalidationStatus: 404, privateCalendarHeaders: true, foldedVevent: true,
  noParticipantDetails: true,
};

describe("staged calendar receipt hashes", () => {
  test("an all-zero placeholder revision or hash is not a staged calendar receipt", () => {
    expect(stagedCalendarReceipt("LT-CORE-16", JSON.stringify(receipt), "friends")).toBe(JSON.stringify(receipt));
    for (const field of ["pagesRevision", "backendRevision"] as const) {
      expect(stagedCalendarReceipt("LT-CORE-16", JSON.stringify({ ...receipt, [field]: "0".repeat(40) }), "friends")).toBeUndefined();
    }
    expect(stagedCalendarReceipt("LT-CORE-16", JSON.stringify({ ...receipt, privateReceiptSha256: "0".repeat(64) }), "friends")).toBeUndefined();
  });
});
