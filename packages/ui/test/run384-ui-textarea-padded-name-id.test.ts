import { describe, expect, test } from "vitest";
import { textareaFieldOf } from "../src/components/Textarea.tsx";

describe("ui-textarea-padded-name-id", () => {
  test("ui-textarea-padded-name-id", () => {
    expect(textareaFieldOf("  notes  ")).toBe("notes"); expect(textareaFieldOf("  notes-field  ")).toBe("notes-field");
    expect(textareaFieldOf("   ")).toBeUndefined(); expect(textareaFieldOf(undefined)).toBeUndefined(); expect(textareaFieldOf("notes")).toBe("notes");
    expect(textareaFieldOf("notes field")).toBe("notes-field"); expect(textareaFieldOf("  notes   field  ")).toBe("notes-field");
  });
});
