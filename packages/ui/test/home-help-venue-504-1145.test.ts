import { describe, expect, test } from "vitest";
import { venueAnswerOf } from "../src/api/homeHelp.ts";

describe("venueAnswerOf", () => {
  test("a 504 gateway timeout is unreachable, like a 502", () => {
    const answer = { reached: true, status: 504, code: "", data: {}, retryAfterSeconds: undefined } as const;
    expect(venueAnswerOf("reveal", answer)).toEqual({ answer: "VenueUnreachable" });
    expect(venueAnswerOf("submit", { ...answer, status: 502 })).toEqual({ answer: "VenueUnreachable" });
    expect(venueAnswerOf("submit", { ...answer, status: 500 })).toEqual({ answer: "VenueFailed" });
  });
});
