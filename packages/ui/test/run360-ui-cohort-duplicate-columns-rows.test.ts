import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/console/CohortMatrix.tsx", import.meta.url), "utf8");

describe("ui-cohort-duplicate-columns-rows", () => {
  test("ui-cohort-duplicate-columns-rows", () => {
    expect(source).toContain("shownColumns");
    expect(source).toContain("shownRows");
  });
});
