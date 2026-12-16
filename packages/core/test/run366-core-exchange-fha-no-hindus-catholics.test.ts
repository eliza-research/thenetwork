import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-no-hindus-catholics", () => {
  test("core-exchange-fha-no-hindus-catholics", () => {
    expect(checkFhaCompliance("no hindus", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no catholics", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no mormons", "housing_apt").ok).toBe(false); expect(checkFhaCompliance("no sikhs", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("sunny room near the park", "housing_apt").ok).toBe(true); expect(checkFhaCompliance("hindus only", "housing_apt").ok).toBe(false);
  });
});
