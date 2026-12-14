import { describe, expect, test } from "vitest";
import { venueAnswerOf } from "../src/api/homeHelp.ts";

describe("ui-homehelp-venue-504", () => {
  test("ui-homehelp-venue-504", () => {
    expect(venueAnswerOf("reveal", { reached: true, status: 504, code: "", data: {}, retryAfterSeconds: undefined })).toEqual({ answer: "VenueUnreachable" });
    expect(venueAnswerOf("reveal", { reached: true, status: 502, code: "", data: {}, retryAfterSeconds: undefined })).toEqual({ answer: "VenueUnreachable" }); expect(venueAnswerOf("reveal", { reached: true, status: 500, code: "", data: {}, retryAfterSeconds: undefined })).toEqual({ answer: "VenueFailed" });
  });
});
