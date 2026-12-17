import { describe, expect, test } from "vitest";
import { fieldErrorLabelOf } from "../src/components/FieldError.tsx";

describe("ui-fielderror-padded-aria-label", () => {
  test("ui-fielderror-padded-aria-label", () => {
    expect(fieldErrorLabelOf("  Code refused  ")).toBe("Code refused");
    expect(fieldErrorLabelOf("   ")).toBeUndefined(); expect(fieldErrorLabelOf(undefined)).toBeUndefined(); expect(fieldErrorLabelOf("Code refused")).toBe("Code refused");
  });
});
