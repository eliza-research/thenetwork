import { describe, expect, test } from "vitest";
import { consentViewLabelOf } from "../src/components/ConsentView.tsx";

describe("ui-consentview-padded-aria-label", () => {
  test("ui-consentview-padded-aria-label", () => {
    expect(consentViewLabelOf("  Allow assistant  ")).toBe("Allow assistant");
    expect(consentViewLabelOf("   ")).toBeUndefined(); expect(consentViewLabelOf(undefined)).toBeUndefined(); expect(consentViewLabelOf("Allow assistant")).toBe("Allow assistant");
  });
});
