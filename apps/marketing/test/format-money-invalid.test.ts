import { describe, expect, test } from "vitest";
import { formatMoney } from "../src/constants.ts";

describe("formatMoney invalid cents", () => {
  test("non-finite and negative amounts render cleanly", () => {
    expect(formatMoney(Number.NaN)).toBe("$0.00");
    expect(formatMoney(Number.POSITIVE_INFINITY)).toBe("$0.00");
    expect(formatMoney(-500)).toBe("-$5.00");
    expect(formatMoney(1050)).toBe("$10.50");
  });
});
