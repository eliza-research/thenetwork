import { describe, expect, test } from "vitest";
import { POSTING_COPY, SEAT_COPY } from "../src/jobs.ts";

describe("posting/seat copy", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(POSTING_COPY)).toBe(true);
    expect(Object.isFrozen(SEAT_COPY)).toBe(true);
  });
});
