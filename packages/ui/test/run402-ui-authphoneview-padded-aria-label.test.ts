import { describe, expect, test } from "vitest";
import { authPhoneViewLabelOf } from "../src/components/AuthPhoneView.tsx";

describe("ui-authphoneview-padded-aria-label", () => {
  test("ui-authphoneview-padded-aria-label", () => {
    expect(authPhoneViewLabelOf("  Confirm phone  ")).toBe("Confirm phone");
    expect(authPhoneViewLabelOf("   ")).toBeUndefined(); expect(authPhoneViewLabelOf(undefined)).toBeUndefined(); expect(authPhoneViewLabelOf("Confirm phone")).toBe("Confirm phone");
  });
});
