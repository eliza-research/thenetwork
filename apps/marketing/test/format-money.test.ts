import { describe, expect, test } from "vitest";
import { formatMicrosUsd, formatUsdCents } from "../web/format.ts";

describe("formatUsdCents", () => {
  test("keeps both decimal places when a $100+ amount has cents", () => {
    expect(formatUsdCents(10_050)).toBe("$100.50");
    expect(formatUsdCents(123_456)).toBe("$1,234.56");
  });

  test("whole $100+ amounts stay compact, including negatives", () => {
    expect(formatUsdCents(10_000)).toBe("$100");
    expect(formatUsdCents(-15_000)).toBe("$-150");
  });

  test("small, missing and negative-zero amounts", () => {
    expect(formatUsdCents(9_999)).toBe("$99.99");
    expect(formatUsdCents(-0.1)).toBe("$0.00");
    expect(formatUsdCents(null)).toBe("$0.00");
    expect(formatUsdCents(Number.NaN)).toBe("$0.00");
  });
});

describe("formatMicrosUsd", () => {
  test("a sub-dollar amount that rounds up to a dollar shows two places", () => {
    expect(formatMicrosUsd(999_960)).toBe("$1.00");
  });

  test("ordinary amounts are unchanged and zero has no minus sign", () => {
    expect(formatMicrosUsd(500_000)).toBe("$0.5000");
    expect(formatMicrosUsd(-500_000)).toBe("$-0.5000");
    expect(formatMicrosUsd(2_000_000)).toBe("$2.00");
    expect(formatMicrosUsd(-1)).toBe("$0.0000");
    expect(formatMicrosUsd(0)).toBe("$0.00");
    expect(formatMicrosUsd(undefined)).toBe("$0.00");
  });
});
