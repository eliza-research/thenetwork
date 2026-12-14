import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("compensation-malformed-comma-grouping", () => {
  test("compensation-malformed-comma-grouping", () => {
    expect(parseCompensationCents("$1,00 per hour")).toBeUndefined();
    expect(parseCompensationCents("$100,000 per year")).toBeGreaterThan(0);
    expect(parseCompensationCents("$25 per hour")).toBeGreaterThan(0);
  });
});
