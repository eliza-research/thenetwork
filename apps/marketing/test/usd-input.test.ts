import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { centsToUsdInputValue } from "../web/format.ts";

const roundTrip = (cents: number) => Math.round((Number.parseFloat(centsToUsdInputValue(cents)) || 0) * 100);

describe("centsToUsdInputValue", () => {
  test("keeps the cents of a BD offer through an edit-form round trip", () => {
    expect(centsToUsdInputValue(25_050)).toBe("250.5");
    expect(roundTrip(25_050)).toBe(25_050);
    expect(roundTrip(25_049)).toBe(25_049);
    expect(roundTrip(1)).toBe(1);
    expect(roundTrip(0)).toBe(0);
    expect(roundTrip(9_999_999)).toBe(9_999_999);
  });

  test("the BD deal form wires the exact value, cent step, and cent save together", () => {
    const form = readFileSync(new URL("../web/workspaces/OutreachPipelines.tsx", import.meta.url), "utf8");
    const offerInput = form.split("\n").find((line) => line.includes('id="bd-offer"'));
    expect(offerInput).toContain('type="number"');
    expect(offerInput).toContain('step="0.01"');
    expect(form).toContain("setBdOfferUsd(centsToUsdInputValue(deal.offeredCents))");
    expect(form).toContain("Math.round((Number.parseFloat(bdOfferUsd) || 0) * 100)");
  });
});
