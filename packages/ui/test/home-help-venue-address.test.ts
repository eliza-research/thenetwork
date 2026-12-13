import { describe, expect, test } from "vitest";
import { venueAnswerOf } from "../src/api/homeHelp.ts";
import type { StepAnswer } from "../src/api/stepPages.ts";

const reveal = (address: unknown): StepAnswer => ({
  reached: true,
  status: 200,
  code: "",
  data: { address },
  retryAfterSeconds: undefined,
});

describe("venueAnswerOf reveal address", () => {
  test("a blank revealed address is a failed answer, not a reveal of nothing", () => {
    expect(venueAnswerOf("reveal", reveal("   "))).toEqual({ answer: "VenueFailed" });
    expect(venueAnswerOf("reveal", reveal(""))).toEqual({ answer: "VenueFailed" });
    expect(venueAnswerOf("reveal", reveal(undefined))).toEqual({ answer: "VenueFailed" });
  });

  test("a padded revealed address reads trimmed", () => {
    expect(venueAnswerOf("reveal", reveal("  1 Main St  "))).toEqual({ answer: "VenueRevealed", address: "1 Main St" });
    expect(venueAnswerOf("reveal", reveal("1 Main St"))).toEqual({ answer: "VenueRevealed", address: "1 Main St" });
  });
});
