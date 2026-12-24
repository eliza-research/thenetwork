import { describe, expect, it } from "vitest";
import { parseCompensationCents } from "../src/external-recs/career.ts";

describe("semi-monthly and fortnightly pay periods", () => {
  it("reads semi-monthly pay as twice a month and fortnightly pay as every two weeks", () => {
    expect(parseCompensationCents("$2,500 semi-monthly")).toBe(500_000);
    expect(parseCompensationCents("$2,500 semimonthly")).toBe(500_000);
    expect(parseCompensationCents("$2,500 semi monthly")).toBe(500_000);
    expect(parseCompensationCents("$2,000 - $3,000 semi-monthly")).toBe(500_000);
    expect(parseCompensationCents("$2,600 fortnightly")).toBe(Math.round((2_600 * 100 * 26) / 12));
    expect(parseCompensationCents("$5,000 monthly")).toBe(500_000);
    expect(parseCompensationCents("$2,500 biweekly")).toBe(Math.round((2_500 * 100 * 26) / 12));
  });
});
