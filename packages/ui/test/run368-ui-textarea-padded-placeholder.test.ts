import { describe, expect, test } from "vitest";
import { textareaPlaceholderOf } from "../src/components/Textarea.tsx";

describe("ui-textarea-padded-placeholder", () => {
  test("ui-textarea-padded-placeholder", () => {
    expect(textareaPlaceholderOf("  Your note  ")).toBe("Your note");
    expect(textareaPlaceholderOf("Your note")).toBe("Your note"); expect(textareaPlaceholderOf("   ")).toBeUndefined(); expect(textareaPlaceholderOf(undefined)).toBeUndefined();
  });
});
