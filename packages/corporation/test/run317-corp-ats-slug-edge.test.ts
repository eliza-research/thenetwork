import { describe, expect, test } from "vitest";
import { validateSanctionedAtsBoard } from "../src/hiring/ats-intake.ts";

describe("corp-ats-slug-edge", () => {
  test("corp-ats-slug-edge", () => {
    expect(validateSanctionedAtsBoard("greenhouse", "-acme-").ok).toBe(false);
    expect(validateSanctionedAtsBoard("greenhouse", "acme-inc").ok).toBe(true);
  });
});
