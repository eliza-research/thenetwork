import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/ReportCard.tsx", import.meta.url), "utf8");

describe("ui-reportcard-duplicate-steps", () => {
  test("ui-reportcard-duplicate-steps", () => {
    { expect(source).toContain("new Map(steps.map"); }
    { expect(source).toContain("ReportCard"); }
  });
});
