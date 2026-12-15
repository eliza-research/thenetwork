import { describe, expect, test } from "vitest";
import { HeldItemCard } from "../src/components/console/HeldItemCard.tsx";

describe("ui-helditem-blank-reasons", () => {
  test("ui-helditem-blank-reasons", () => {
    { expect(JSON.stringify(HeldItemCard({ held: { status: "HeldWaiting", choice: "RejectHeld", photo: false, minorHidden: false, reasonReady: false, photoLoaded: false, photoReviewed: false } as never, kind: "leak", reasons: "   ", at: "  ", text: "held text", actionsShown: false, reason: "", onReasonChange: () => {}, canRelease: false, canReject: false, onRelease: () => {}, onReject: () => {} }))).toContain("no reason given"); }
    { expect(JSON.stringify(HeldItemCard({ ...{ held: { status: "HeldWaiting", choice: "RejectHeld", photo: false, minorHidden: false, reasonReady: false, photoLoaded: false, photoReviewed: false } as never, kind: "leak", reasons: "   ", at: "  ", text: "held text", actionsShown: false, reason: "", onReasonChange: () => {}, canRelease: false, canReject: false, onRelease: () => {}, onReject: () => {} }, reasons: "contact leak", at: "10:00" }))).toContain("contact leak"); }
  });
});
