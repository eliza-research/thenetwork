import { describe, expect, test } from "vitest";
import { GIG_COPY, GIG_SCAM_PATTERNS } from "../src/gigs.ts";

describe("gig scam patterns/copy", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(GIG_SCAM_PATTERNS)).toBe(true);
    expect(Object.isFrozen(GIG_COPY)).toBe(true);
  });
});
