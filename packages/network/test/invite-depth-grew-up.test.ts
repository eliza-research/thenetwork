import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";
describe("inviteVouchEvidence grew up together", () => {
  test("grew-up-together and since-kids read as well depth", () => {
    expect(inviteVouchEvidence("we grew up together, known her for twenty years")).toEqual({ durationMonths: 240, depth: "well" });
    expect(inviteVouchEvidence("known him since we were kids, ten years")).toEqual({ durationMonths: 120, depth: "well" });
  });
});
