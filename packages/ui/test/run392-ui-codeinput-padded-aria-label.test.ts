import { describe, expect, test } from "vitest";
import { codeInputLabelOf } from "../src/components/CodeInput.tsx";

describe("ui-codeinput-padded-aria-label", () => {
  test("ui-codeinput-padded-aria-label", () => {
    expect(codeInputLabelOf("  One-time code  ")).toBe("One-time code");
    expect(codeInputLabelOf("   ")).toBeUndefined(); expect(codeInputLabelOf(undefined)).toBeUndefined(); expect(codeInputLabelOf("One-time code")).toBe("One-time code");
  });
});
