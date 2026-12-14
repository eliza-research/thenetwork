import { describe, expect, test } from "vitest";
import { validateSanctionedAtsBoard } from "../src/hiring/ats-intake.ts";

describe("corp-ats-slug-repeated-separator", () => {
  test("corp-ats-slug-repeated-separator", () => {
    expect(validateSanctionedAtsBoard("greenhouse", "acme--labs").ok).toBe(false); expect(validateSanctionedAtsBoard("greenhouse", "acme__labs").ok).toBe(false);
    expect(validateSanctionedAtsBoard("greenhouse", "acme-labs_1").ok).toBe(true); expect(validateSanctionedAtsBoard("lever", "acme").ok).toBe(true);
  });
});
