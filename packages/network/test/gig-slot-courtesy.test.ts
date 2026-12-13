import { describe, expect, test } from "vitest";
import { gigSlotAnswer } from "../src/gigs.ts";

describe("gigSlotAnswer courtesy", () => {
  test("reads two please and 2?", () => {
    expect(gigSlotAnswer("two please")).toBe(2);
    expect(gigSlotAnswer("2?")).toBe(2);
    expect(gigSlotAnswer("two")).toBe(2);
    expect(gigSlotAnswer("banana")).toBeUndefined();
  });
});
