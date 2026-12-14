import { describe, expect, test } from "vitest";
import { classifyVenueRejection } from "../src/network.ts";

describe("net-venue-rejection-negated", () => {
  test("net-venue-rejection-negated", () => {
    expect(classifyVenueRejection("not too far, just no")).toBe("bare_no"); expect(classifyVenueRejection("it is not too loud")).toBe("bare_no");
    expect(classifyVenueRejection("too far for me")).toBe("too_far"); expect(classifyVenueRejection("not too far, but too loud")).toBe("wrong_vibe"); expect(classifyVenueRejection("not too loud, but too far")).toBe("too_far");
  });
});
