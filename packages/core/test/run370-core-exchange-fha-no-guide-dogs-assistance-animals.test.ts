import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-guide-dogs-assistance-animals", () => {
  test("core-exchange-fha-no-guide-dogs-assistance-animals", () => {
    expect(checkFhaCompliance("no guide dogs", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no assistance animals", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("no service dogs", "housing_apt").ok).toBe(false);
  });
});
