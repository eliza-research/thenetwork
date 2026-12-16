import { describe, expect, test } from "vitest";
import { visibleNoteText } from "../src/components/console/ConfigField.tsx";

describe("ui-configfield-blank-review", () => {
  test("ui-configfield-blank-review", () => {
    expect(visibleNoteText("")).toBe("");
    expect(visibleNoteText("   ")).toBe("");
    expect(visibleNoteText("\u200b")).toBe("");
    expect(visibleNoteText("\u200b\u200c\ufeff")).toBe("");
    expect(visibleNoteText(undefined)).toBe("");
    expect(visibleNoteText(" \u200bmanual\u200b ")).toBe("manual");
  });
});
