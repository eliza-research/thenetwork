import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("platform-comp-inverted-range", () => {
  test("platform-comp-inverted-range", () => {
    expect(parseCompensationCents("$150k-$100k")).toBe(parseCompensationCents("$100k-$150k"));
    expect(parseCompensationCents("$150k-$100k")).toBeGreaterThan(0);
  });
});
