import { describe, expect, test } from "vitest";
import { sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("network-arrival-cue-surrogate", () => {
  test("network-arrival-cue-surrogate", () => {
    expect(sanitizeArrivalCue(`${"a".repeat(79)}😀`)).toBe("a".repeat(79));
    expect(sanitizeArrivalCue("red jacket")).toBe("red jacket");
  });
});
