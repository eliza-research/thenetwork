import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-cohort-driver-nan-lift", () => {
  test("ui-cohort-driver-nan-lift", () => {
    { const source = readFileSync(new URL("../src/components/console/CohortMatrix.tsx", import.meta.url), "utf8"); expect(source).toContain("Number.isFinite(driver.liftPct)"); }
    { expect(source).toContain("signed"); }
  });
});
