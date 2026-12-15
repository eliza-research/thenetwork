import { describe, expect, test } from "vitest";
import { HeldItemCard } from "../src/components/console/HeldItemCard.tsx";

describe("ui-helditem-blank-photoerror", () => {
  test("ui-helditem-blank-photoerror", () => {
    { expect(JSON.stringify(HeldItemCard({ held: { status: "HeldWaiting", choice: "RejectHeld", photo: true, minorHidden: false, reasonReady: false, photoLoaded: false, photoReviewed: false } as never, kind: "photo", reasons: "photo review", actionsShown: false, reason: "", onReasonChange: () => {}, canRelease: false, canReject: false, onRelease: () => {}, onReject: () => {}, photoError: "   " }))).not.toContain("alert"); }
    { expect(JSON.stringify(HeldItemCard({ ...{ held: { status: "HeldWaiting", choice: "RejectHeld", photo: true, minorHidden: false, reasonReady: false, photoLoaded: false, photoReviewed: false } as never, kind: "photo", reasons: "photo review", actionsShown: false, reason: "", onReasonChange: () => {}, canRelease: false, canReject: false, onRelease: () => {}, onReject: () => {}, photoError: "   " }, photoError: "photo failed to load" }))).toContain("photo failed to load"); }
  });
});
