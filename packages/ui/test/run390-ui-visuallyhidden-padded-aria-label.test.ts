import { describe, expect, test } from "vitest";
import { visuallyHiddenLabelOf } from "../src/components/VisuallyHidden.tsx";

describe("ui-visuallyhidden-padded-aria-label", () => {
  test("ui-visuallyhidden-padded-aria-label", () => {
    expect(visuallyHiddenLabelOf("  Hidden name  ")).toBe("Hidden name");
    expect(visuallyHiddenLabelOf("   ")).toBeUndefined(); expect(visuallyHiddenLabelOf(undefined)).toBeUndefined(); expect(visuallyHiddenLabelOf("Hidden name")).toBe("Hidden name");
  });
});
