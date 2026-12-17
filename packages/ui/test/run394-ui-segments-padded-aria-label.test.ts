import { describe, expect, test } from "vitest";
import { segmentsLabelOf } from "../src/components/console/Segments.tsx";

describe("ui-segments-padded-aria-label", () => {
  test("ui-segments-padded-aria-label", () => {
    expect(segmentsLabelOf("  View choice  ")).toBe("View choice");
    expect(segmentsLabelOf("   ")).toBeUndefined(); expect(segmentsLabelOf(undefined)).toBeUndefined(); expect(segmentsLabelOf("View choice")).toBe("View choice");
  });
});
