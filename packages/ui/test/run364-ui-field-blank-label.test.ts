import { describe, expect, test } from "vitest";
import { shownFieldLabel } from "../src/components/Field.tsx";

describe("ui-field-blank-label", () => {
  test("ui-field-blank-label", () => {
    expect(shownFieldLabel("")).toBe("Field");
    expect(shownFieldLabel("   ")).toBe("Field");
    expect(shownFieldLabel(" Name ")).toBe("Name");
    expect(shownFieldLabel("Name")).toBe("Name");
  });
});
