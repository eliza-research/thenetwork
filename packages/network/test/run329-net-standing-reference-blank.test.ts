import { describe, expect, test } from "vitest";
import { standingIntentReference } from "../src/standing-intents.ts";

describe("net-standing-reference-blank", () => {
  test("net-standing-reference-blank", () => {
    expect(() => standingIntentReference("", "", "")).toThrow(); expect(() => standingIntentReference("ntwrk", "m1", " ")).toThrow();
    expect(standingIntentReference("ntwrk", "m1", "k1")).toMatch(/^INT-[A-P]{12}$/);
  });
});
