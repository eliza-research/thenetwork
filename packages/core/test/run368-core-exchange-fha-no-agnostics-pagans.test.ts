import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-agnostics-pagans", () => {
  test("core-exchange-fha-no-agnostics-pagans", () => {
    expect(checkFhaCompliance("no agnostics", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no pagans", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no jains", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no atheists", "housing_apt").ok).toBe(false);
  });
});
