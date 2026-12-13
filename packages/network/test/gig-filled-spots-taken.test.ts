import { describe, expect, test } from "vitest";
import { detectGigScam, gigFilledTarget, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig filled spots taken", () => {
  test("gig filled spots taken", () => {
    expect(gigFilledTarget("All spots are taken")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
