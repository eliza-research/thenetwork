import { describe, expect, test } from "vitest";
import { segmentsFieldOf } from "../src/components/console/Segments.tsx";

describe("ui-segments-padded-name-value-label", () => {
  test("ui-segments-padded-name-value-label", () => {
    expect(segmentsFieldOf("  cadence  ")).toBe("cadence"); expect(segmentsFieldOf("  weekly  ")).toBe("weekly"); expect(segmentsFieldOf("  Cadence  ")).toBe("Cadence");
    expect(segmentsFieldOf("   ")).toBeUndefined(); expect(segmentsFieldOf(undefined)).toBeUndefined(); expect(segmentsFieldOf("weekly")).toBe("weekly");
    expect(segmentsFieldOf(null)).toBeNull();
  });
});
