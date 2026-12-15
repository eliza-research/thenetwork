import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("plat-comp-usd-k-suffix", () => {
  test("plat-comp-usd-k-suffix", () => {
    expect(parseCompensationCents("120k USD")).toBe(1000000);
  });
});
