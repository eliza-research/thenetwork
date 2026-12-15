import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("plat-comp-usd-prefix", () => {
  test("plat-comp-usd-prefix", () => {
    expect(parseCompensationCents("USD 120,000 per year")).toBe(1000000);
    expect(parseCompensationCents("$120,000 per year")).toBe(1000000);
    expect(parseCompensationCents("competitive salary")).toBeUndefined();
  });
});
