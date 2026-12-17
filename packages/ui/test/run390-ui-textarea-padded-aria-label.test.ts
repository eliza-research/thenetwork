import { describe, expect, test } from "vitest";
import { textareaLabelOf } from "../src/components/Textarea.tsx";

describe("ui-textarea-padded-aria-label", () => {
  test("ui-textarea-padded-aria-label", () => {
    expect(textareaLabelOf("  Your note  ")).toBe("Your note");
    expect(textareaLabelOf("   ")).toBeUndefined(); expect(textareaLabelOf(undefined)).toBeUndefined(); expect(textareaLabelOf("Your note")).toBe("Your note");
  });
});
