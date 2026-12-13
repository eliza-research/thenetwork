import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";
describe("inviteVouchEvidence go way back", () => {
  test("go way back is well depth with the stated duration", () => {
    expect(inviteVouchEvidence("we go way back, known her for ten years")).toEqual({ durationMonths: 120, depth: "well" });
    expect(inviteVouchEvidence("we are close, known her for ten years")).toEqual({ durationMonths: 120, depth: "well" });
  });
});
