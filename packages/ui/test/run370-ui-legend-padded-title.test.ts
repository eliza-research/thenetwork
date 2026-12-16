import { describe, expect, test } from "vitest";
import { legendTitleOf } from "../src/components/console/Legend.tsx";

describe("ui-legend-padded-title", () => {
  test("ui-legend-padded-title", () => {
    expect(legendTitleOf("  Layers  ")).toBe("Layers");
    expect(legendTitleOf("Layers")).toBe("Layers"); expect(legendTitleOf("   ")).toBe("Layers"); expect(legendTitleOf(undefined)).toBe("Layers");
  });
});
