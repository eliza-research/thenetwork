import { describe, expect, test } from "vitest";
import { inspectorSectionLabelOf } from "../src/components/console/InspectorSection.tsx";

describe("ui-inspectorsection-padded-aria-label", () => {
  test("ui-inspectorsection-padded-aria-label", () => {
    expect(inspectorSectionLabelOf("  Facts  ")).toBe("Facts");
    expect(inspectorSectionLabelOf("   ")).toBeUndefined(); expect(inspectorSectionLabelOf(undefined)).toBeUndefined(); expect(inspectorSectionLabelOf("Facts")).toBe("Facts");
  });
});
