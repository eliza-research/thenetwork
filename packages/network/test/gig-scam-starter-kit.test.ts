import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("detectGigScam starter kit", () => {
  test("starter kit and hold deposit read as scam cues", () => {
    expect(detectGigScam("buy a starter kit to begin")).toBe(true);
    expect(detectGigScam("send a deposit to hold the job")).toBe(true);
    expect(detectGigScam("upfront fee required")).toBe(true);
    expect(detectGigScam("help moving furniture on Saturday")).toBe(false);
  });
});
