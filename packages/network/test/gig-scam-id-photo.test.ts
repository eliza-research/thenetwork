import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam id photo", () => {
  test("sending a photo/copy of ID or passport is a scam cue", () => {
    expect(detectGigScam("Send a photo of your ID to start")).toBe(true);
    expect(detectGigScam("Upload a copy of your passport")).toBe(true);
    expect(detectGigScam("Bring your ID on the first day")).toBe(false);
  });
});
