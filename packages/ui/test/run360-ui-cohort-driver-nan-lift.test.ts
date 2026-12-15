import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/console/CohortMatrix.tsx", import.meta.url), "utf8");

describe("ui-cohort-driver-nan-lift", () => {
  test("ui-cohort-driver-nan-lift", () => {
    expect(source).toContain("Number.isFinite(driver.liftPct)");
    expect(source).toContain("signed");
  });
});
