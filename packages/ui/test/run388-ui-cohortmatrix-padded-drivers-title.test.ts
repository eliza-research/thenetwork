import { describe, expect, test } from "vitest";
import { cohortDriversTitleOf } from "../src/components/console/CohortMatrix.tsx";

describe("ui-cohortmatrix-padded-drivers-title", () => {
  test("ui-cohortmatrix-padded-drivers-title", () => {
    expect(cohortDriversTitleOf("  Drivers  ")).toBe("Drivers");
    expect(cohortDriversTitleOf("   ")).toBe("Retention drivers"); expect(cohortDriversTitleOf(undefined)).toBe("Retention drivers"); expect(cohortDriversTitleOf("Drivers")).toBe("Drivers");
  });
});
