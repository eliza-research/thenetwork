import { describe, expect, test } from "vitest";
import { checkboxLabel } from "../src/components/Checkbox.tsx";

describe("ui-checkbox-blank-aria-label", () => {
  test("ui-checkbox-blank-aria-label", () => {
    expect(checkboxLabel("")).toBeUndefined();
    expect(checkboxLabel("   ")).toBeUndefined();
    expect(checkboxLabel("\u200B\u200C")).toBeUndefined();
    expect(checkboxLabel(" Accept ")).toBe("Accept");
    expect(checkboxLabel(undefined)).toBeUndefined();
  });
});
