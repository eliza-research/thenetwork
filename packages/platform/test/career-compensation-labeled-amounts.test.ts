import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("parseCompensationCents labeled amounts", () => {
  test("an unreadable labeled amount does not hide a later readable one", () => {
    expect(parseCompensationCents("Reward: $0. Salary: $120,000 per year")).toBe(1_000_000);
    expect(parseCompensationCents("Budget: $120k-$100k. Salary: $90k per year")).toBe(750_000);
  });

  test("a lone unreadable labeled amount still reads as no compensation", () => {
    expect(parseCompensationCents("Reward: $0")).toBeUndefined();
    expect(parseCompensationCents("Salary: $80/hr - $100/day")).toBeUndefined();
  });

  test("the first readable labeled amount still wins", () => {
    expect(parseCompensationCents("Salary: $120,000 per year. Reward: $5,000")).toBe(1_000_000);
  });
});
