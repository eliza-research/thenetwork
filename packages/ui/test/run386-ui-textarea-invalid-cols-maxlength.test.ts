import { describe, expect, test } from "vitest";
import { textareaColsOf, textareaMaxLengthOf } from "../src/components/Textarea.tsx";

describe("ui-textarea-invalid-cols-maxlength", () => {
  test("ui-textarea-invalid-cols-maxlength", () => {
    expect(textareaColsOf(Number.NaN)).toBeUndefined(); expect(textareaColsOf(40.8)).toBe(40); expect(textareaMaxLengthOf(-1)).toBeUndefined(); expect(textareaMaxLengthOf(280.9)).toBe(280);
    expect(textareaColsOf(undefined)).toBeUndefined(); expect(textareaColsOf(40)).toBe(40); expect(textareaMaxLengthOf(undefined)).toBeUndefined();
  });
});
