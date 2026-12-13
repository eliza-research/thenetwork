import { describe, expect, test } from "bun:test";
import { inviteVouchEvidence } from "../src/invitation";

describe("inviteVouchEvidence well over", () => {
  test("well over a duration is not knowing someone well", () => {
    expect(inviteVouchEvidence("I've known her well over two years")).toBeUndefined();
    expect(
      inviteVouchEvidence("well over two years, I know her somewhat"),
    ).toEqual({ durationMonths: 24, depth: "somewhat" });
  });

  test("knowing someone well still reads as well", () => {
    expect(inviteVouchEvidence("I know her well, over two years")).toEqual({
      durationMonths: 24,
      depth: "well",
    });
  });
});
