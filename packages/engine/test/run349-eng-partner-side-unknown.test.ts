import { describe, expect, test } from "vitest";
import { partnerSide } from "../src/match/profile.ts";

describe("eng-partner-side-unknown", () => {
  test("eng-partner-side-unknown", () => {
    expect(() => partnerSide("Hire" as never, "Banana" as never)).toThrow(RangeError);
    expect(partnerSide("Hire" as never, "Offering" as never)).toBe("Seeking");
    expect(partnerSide("Friend" as never, "Peer" as never)).toBe("Peer");
  });
});
