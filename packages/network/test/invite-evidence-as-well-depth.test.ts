import { describe, expect, test } from "bun:test";
import { inviteVouchEvidence } from "../src/invitation";

describe("inviteVouchEvidence as well / well-known depth", () => {
  test("as well does not state a depth", () => {
    expect(inviteVouchEvidence("known her 2 years as well")).toBeUndefined();
  });

  test("well-known does not state a depth", () => {
    expect(
      inviteVouchEvidence("known her 2 years, she is well-known"),
    ).toBeUndefined();
  });

  test("a stated depth beside as well or well-known still reads", () => {
    expect(inviteVouchEvidence("known her 2 years, well, as well")).toEqual({
      durationMonths: 24,
      depth: "well",
    });
    expect(
      inviteVouchEvidence("known her 2 years, somewhat, she is well-known"),
    ).toEqual({ durationMonths: 24, depth: "somewhat" });
  });
});
