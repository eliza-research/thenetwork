import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("parseCompensationCents reversed range", () => {
  test("a range written high to low reads at the same midpoint", () => {
    expect(parseCompensationCents("$200k - $100k per year")).toBe(parseCompensationCents("$100k - $200k per year"));
    expect(parseCompensationCents("$200,000 to $100,000 a year")).toBe(parseCompensationCents("$100,000 to $200,000 a year"));
    expect(parseCompensationCents("$80 - $40 per hour")).toBe(parseCompensationCents("$40 - $80 per hour"));
  });

  test("ordinary compensation text keeps its reading", () => {
    expect(parseCompensationCents("$150k per year")).toBe(1_250_000);
    expect(parseCompensationCents("competitive salary")).toBeUndefined();
    expect(parseCompensationCents("$0 per year")).toBeUndefined();
  });
});
