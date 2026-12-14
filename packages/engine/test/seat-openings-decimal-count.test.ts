import { describe, expect, test } from "vitest";
import { businessSeatCapacity } from "../src/packs/business/seats.ts";

const capacity = (tag: string) => {
  const input = {
    members: [{ id: "job:p1" }],
    facets: [{ id: "job:p1:openings", memberId: "job:p1", tags: [tag], value: "" }],
    interactions: [],
    openOpportunities: [],
  };
  return businessSeatCapacity(input as never).facets[0]!;
};

describe("businessSeatCapacity openings tag", () => {
  test("a fractional or non-numeric openings count reads as no openings instead of throwing", () => {
    for (const tag of ["peon:openings:2.5", "peon:openings:abc", "business:openings:1.5"]) {
      expect(capacity(tag).value).toBe("Openings: 0 of 0");
      expect(capacity(tag).tags).toEqual(["peon:openings:0", "peon:seat_cap:0"]);
    }
  });
  test("only a plain decimal count posts openings", () => {
    expect(capacity("peon:openings:3").value).toBe("Openings: 3 of 3");
    expect(capacity("peon:openings: 3 ").value).toBe("Openings: 3 of 3");
    expect(capacity("peon:openings:0x10").value).toBe("Openings: 0 of 0");
    expect(capacity("peon:openings:1e2").value).toBe("Openings: 0 of 0");
    expect(capacity("peon:openings:-3").value).toBe("Openings: 0 of 0");
  });
});
