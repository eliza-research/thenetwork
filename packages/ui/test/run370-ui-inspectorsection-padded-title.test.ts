import { describe, expect, test } from "vitest";
import { inspectorTitleOf } from "../src/components/console/InspectorSection.tsx";

describe("ui-inspectorsection-padded-title", () => {
  test("ui-inspectorsection-padded-title", () => {
    expect(inspectorTitleOf("  Facts  ")).toBe("Facts");
    expect(inspectorTitleOf("Facts")).toBe("Facts"); expect(inspectorTitleOf("Member facts")).toBe("Member facts");
  });
});
