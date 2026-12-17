import { describe, expect, test } from "vitest";
import { factLineLabelOf } from "../src/components/console/FactLine.tsx";

describe("ui-factline-padded-aria-label", () => {
  test("ui-factline-padded-aria-label", () => {
    expect(factLineLabelOf("  Member facts  ")).toBe("Member facts");
    expect(factLineLabelOf("   ")).toBeUndefined(); expect(factLineLabelOf(undefined)).toBeUndefined(); expect(factLineLabelOf("Member facts")).toBe("Member facts");
  });
});
