import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence childhood best friends depth", () => {
  it("reads a modified best-friends statement as well-known", () => {
    expect(inviteVouchEvidence("We've known each other for ten years and we're childhood best friends"))
      .toEqual({ durationMonths: 120, depth: "well" });
    expect(inviteVouchEvidence("We've known each other for ten years and she's my old best friend"))
      .toEqual({ durationMonths: 120, depth: "well" });
  });
  it("controls: the plain form still reads, and no depth still fails", () => {
    expect(inviteVouchEvidence("We've known each other for ten years and we're best friends"))
      .toEqual({ durationMonths: 120, depth: "well" });
    expect(inviteVouchEvidence("We've known each other for ten years")).toBeUndefined();
  });
});
