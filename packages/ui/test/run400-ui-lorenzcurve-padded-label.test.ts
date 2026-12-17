import { describe, expect, test } from "vitest";
import { lorenzCurveLabelOf } from "../src/components/console/LorenzCurve.tsx";

describe("ui-lorenzcurve-padded-label", () => {
  test("ui-lorenzcurve-padded-label", () => {
    expect(lorenzCurveLabelOf("  Exposure curve  ")).toBe("Exposure curve");
    expect(lorenzCurveLabelOf("   ")).toBeUndefined(); expect(lorenzCurveLabelOf(undefined)).toBeUndefined(); expect(lorenzCurveLabelOf("Exposure curve")).toBe("Exposure curve");
  });
});
