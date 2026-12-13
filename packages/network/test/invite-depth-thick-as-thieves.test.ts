import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence thick-as-thieves depth", () => {
  it("reads the idioms as well-known", () => {
    expect(inviteVouchEvidence("We are thick as thieves, known her for 3 years")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("Joined at the hip for two years")).toEqual({ durationMonths: 24, depth: "well" });
  });
  it("controls: a negated idiom is not well-known depth", () => {
    expect(inviteVouchEvidence("Not thick as thieves, known her for 3 years")?.depth).not.toBe("well");
  });
});
