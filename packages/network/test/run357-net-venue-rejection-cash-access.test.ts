import { describe, expect, test } from "vitest";
import { classifyVenueRejection } from "../src/network.ts";

describe("net-venue-rejection-cash-access", () => {
  test("net-venue-rejection-cash-access", () => {
    expect(classifyVenueRejection("it is cash only")).toBe("price");
    expect(classifyVenueRejection("no step-free access")).toBe("red_line");
    expect(classifyVenueRejection("no seating at all")).toBe("wrong_vibe");
    expect(classifyVenueRejection("no thanks")).toBe("bare_no");
  });
});
