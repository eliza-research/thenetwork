import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";
describe("inviteVouchEvidence lifelong", () => {
  test("lifelong and whole-life read as well depth", () => {
    expect(inviteVouchEvidence("she is a lifelong friend, known her for ten years")).toEqual({ durationMonths: 120, depth: "well" });
    expect(inviteVouchEvidence("known her my whole life, twenty years")).toEqual({ durationMonths: 240, depth: "well" });
    expect(inviteVouchEvidence("we are close, known her for ten years")).toEqual({ durationMonths: 120, depth: "well" });
  });
});
