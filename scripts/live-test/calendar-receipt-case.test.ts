import { describe, expect, test } from "vitest";
import { stagedCalendarReceipt } from "./calendar.ts";

const receipt = (invalidation: string, verificationPhase: number) => JSON.stringify({
  app: "ntwrk",
  verificationPhase,
  pagesRevision: "a".repeat(40),
  backendRevision: "b".repeat(40),
  privateReceiptSha256: "c".repeat(64),
  revealStatus: 200,
  requestStatus: 200,
  revealPostStatus: 405,
  requestExpiryStatus: 404,
  revealExpiryStatus: 404,
  invalidation,
  invalidationStatus: 404,
  privateCalendarHeaders: true,
  foldedVevent: true,
  noParticipantDetails: true,
});

describe("staged calendar receipt case", () => {
  test("accepts each staged calendar case with its own invalidation", () => {
    expect(stagedCalendarReceipt("LT-CORE-16", receipt("reschedule", 1), "ntwrk")).toBeDefined();
    expect(stagedCalendarReceipt("LT-SITE-10", receipt("cancel", 5), "ntwrk")).toBeDefined();
  });

  test("another case id is not read as LT-SITE-10", () => {
    expect(stagedCalendarReceipt("LT-CORE-99", receipt("cancel", 5), "ntwrk")).toBeUndefined();
    expect(stagedCalendarReceipt("", receipt("cancel", 5), "ntwrk")).toBeUndefined();
  });
});
