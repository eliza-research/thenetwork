import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-job-has-been-taken", () => {
  test("gig-the-job-has-been-taken", () => {
    expect(gigFilledTarget("The job has been taken")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
