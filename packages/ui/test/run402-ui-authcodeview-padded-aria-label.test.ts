import { describe, expect, test } from "vitest";
import { authCodeViewLabelOf } from "../src/components/AuthCodeView.tsx";

describe("ui-authcodeview-padded-aria-label", () => {
  test("ui-authcodeview-padded-aria-label", () => {
    expect(authCodeViewLabelOf("  Enter code  ")).toBe("Enter code");
    expect(authCodeViewLabelOf("   ")).toBeUndefined(); expect(authCodeViewLabelOf(undefined)).toBeUndefined(); expect(authCodeViewLabelOf("Enter code")).toBe("Enter code");
  });
});
