import { describe, expect, test } from "vitest";
import { venueAnswerOf } from "../src/api/homeHelp.ts";
import type { StepAnswer } from "../src/api/stepPages.ts";

const reveal = (address: unknown): StepAnswer => ({
  reached: true, status: 200, code: "", data: { address }, retryAfterSeconds: undefined,
});

describe("venueAnswerOf", () => {
  test("a whitespace-only address is not a revealed address", () => {
    expect(venueAnswerOf("reveal", reveal("   "))).toEqual({ answer: "VenueFailed" });
    expect(venueAnswerOf("reveal", reveal(""))).toEqual({ answer: "VenueFailed" });
  });

  test("an ordinary address is still revealed, trimmed", () => {
    expect(venueAnswerOf("reveal", reveal("  1 Main St  "))).toEqual({
      answer: "VenueRevealed", address: "1 Main St",
    });
  });
});
