import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-job-is-taken", () => {
  test("gig-the-job-is-taken", () => {
    expect(gigFilledTarget("The job is taken")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
