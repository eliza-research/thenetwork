import { describe, expect, test } from "vitest";
import { segmentLabelOf } from "../src/components/console/Segments.tsx";

describe("ui-segments-padded-option-label", () => {
  test("ui-segments-padded-option-label", () => {
    expect(segmentLabelOf("  Open  ")).toBe("Open");
    expect(segmentLabelOf("Open")).toBe("Open"); expect(segmentLabelOf("All lanes")).toBe("All lanes");
  });
});
