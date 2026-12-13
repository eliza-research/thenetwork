import { describe, expect, test } from "vitest";
import { currencySymbolFor } from "../src/constants.ts";

describe("currencySymbolFor symbols", () => {
  test("non-dollar currencies get their own symbol", () => {
    expect(currencySymbolFor("JPY")).toBe("¥");
    expect(currencySymbolFor("inr")).toBe("₹");
    expect(currencySymbolFor("KRW")).toBe("₩");
    expect(currencySymbolFor("USD")).toBe("$");
    expect(currencySymbolFor("GBP")).toBe("£");
  });
});
