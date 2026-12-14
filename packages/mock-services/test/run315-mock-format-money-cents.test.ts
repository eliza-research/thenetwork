import { describe, expect, test } from "vitest";
import { formatMoney } from "../src/web/layout.ts";

describe("mock-format-money-cents", () => {
  test("mock-format-money-cents", () => {
    expect(formatMoney(150)).toBe("$1.50");
    expect(formatMoney(49)).toBe("$0.49");
    expect(formatMoney(NaN)).toBe("Free");
  });
});
