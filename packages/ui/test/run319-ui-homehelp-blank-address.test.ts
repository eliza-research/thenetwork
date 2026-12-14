import { describe, expect, test } from "vitest";
import { venueAnswerOf } from "../src/api/homeHelp.ts";

describe("ui-homehelp-blank-address", () => {
  test("ui-homehelp-blank-address", () => {
    expect(venueAnswerOf("reveal", { reached: true, status: 200, code: "", data: { address: "   " }, retryAfterSeconds: undefined })).toEqual({ answer: "VenueFailed" });
    expect(venueAnswerOf("reveal", { reached: true, status: 200, code: "", data: { address: " 1 Main St " }, retryAfterSeconds: undefined })).toEqual({ answer: "VenueRevealed", address: "1 Main St" });
  });
});
