import { describe, expect, test } from "vitest";
import { validateSanctionedAtsBoard } from "../src/hiring/ats-intake.ts";

describe("corp-ats-slug-separator-only", () => {
  test("corp-ats-slug-separator-only", () => {
    expect(validateSanctionedAtsBoard("greenhouse", "___").ok).toBe(false);
    expect(validateSanctionedAtsBoard("greenhouse", "-_-").ok).toBe(false);
    expect(validateSanctionedAtsBoard("greenhouse", "acme-inc").ok).toBe(true);
  });
});
