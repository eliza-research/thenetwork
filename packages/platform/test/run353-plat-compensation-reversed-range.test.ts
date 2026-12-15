import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("plat-compensation-reversed-range", () => {
  test("plat-compensation-reversed-range", () => {
    expect(parseCompensationCents("$120k-$100k per year")).toBe(parseCompensationCents("$100k-$120k per year"));
    expect(parseCompensationCents("$100k-$120k per year")).toBeGreaterThan(0);
  });
});
