import { describe, expect, it } from "vitest";
import { validateSanctionedAtsBoard } from "./ats-intake.ts";
describe("ATS board slug", () => {
  it("refuses a slug of separators only", () => {
    expect(validateSanctionedAtsBoard("greenhouse", "acme-inc").ok).toBe(true);
    expect(validateSanctionedAtsBoard("greenhouse", "_").ok).toBe(false);
    expect(validateSanctionedAtsBoard("lever", "-_-").ok).toBe(false);
    expect(validateSanctionedAtsBoard("ashby", "-acme").ok).toBe(false);
  });
});
