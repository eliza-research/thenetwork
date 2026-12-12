import { describe, expect, test } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

// priceCents is a monthly figure for salary-like pay: annual pay is divided by 12
// and monthly pay is taken as-is, so weekly pay must be scaled by 52/12 (and
// biweekly pay by 26/12) to sit on the same scale.
const monthly = (dollars: number, periodsPerYear: number) =>
  Math.round((dollars * 100 * periodsPerYear) / 12);

describe("parseCompensationCents weekly and biweekly pay", () => {
  test("a weekly range with k suffixes is not read as yearly pay", () => {
    expect(parseCompensationCents("$2k - $3k/week")).toBe(monthly(2_500, 52));
    expect(parseCompensationCents("$1,000/week - $1,200/week")).toBe(monthly(1_100, 52));
  });

  test("weekly spellings scale to the monthly figure", () => {
    expect(parseCompensationCents("$2,500/week")).toBe(monthly(2_500, 52));
    expect(parseCompensationCents("$2,500 per week")).toBe(monthly(2_500, 52));
    expect(parseCompensationCents("$2,500 weekly")).toBe(monthly(2_500, 52));
    expect(parseCompensationCents("$2,500/wk")).toBe(monthly(2_500, 52));
    expect(parseCompensationCents("$2,500 a week")).toBe(monthly(2_500, 52));
    expect(parseCompensationCents("$2k to $3k / week")).toBe(monthly(2_500, 52));
  });

  test("biweekly pay scales by 26 periods a year", () => {
    expect(parseCompensationCents("$5,000/biweekly")).toBe(monthly(5_000, 26));
    expect(parseCompensationCents("$5,000 every two weeks")).toBe(monthly(5_000, 26));
    expect(parseCompensationCents("$5,000 bi-weekly")).toBe(monthly(5_000, 26));
    expect(parseCompensationCents("$5,000 / 2 weeks")).toBe(monthly(5_000, 26));
  });

  test("existing units keep their scale", () => {
    expect(parseCompensationCents("$120k/year")).toBe(1_000_000);
    expect(parseCompensationCents("$10,000/month")).toBe(1_000_000);
    expect(parseCompensationCents("$6,000 monthly")).toBe(600_000);
    expect(parseCompensationCents("$80/hr")).toBe(8_000);
    expect(parseCompensationCents("$80/hr - $100/day")).toBeUndefined();
    expect(parseCompensationCents("$2,500/week - $10,000/month")).toBeUndefined();
    expect(parseCompensationCents("$1,000/wk - $1,400 / month")).toBeUndefined();
    expect(parseCompensationCents("$1000/week - $1200/bi-weekly")).toBeUndefined();
  });
});
