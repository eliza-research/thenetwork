import { describe, expect, test } from "vitest";
import { shownFieldLabel } from "../src/components/Field.tsx";

describe("ui-field-blank-label", () => {
  test("ui-field-blank-label", () => {
    expect(shownFieldLabel("")).toBe("Field");
    expect(shownFieldLabel("   ")).toBe("Field");
    expect(shownFieldLabel(" Name ")).toBe("Name");
    expect(shownFieldLabel("Name")).toBe("Name");
    expect(shownFieldLabel([" "])).toBe("Field");
    expect(shownFieldLabel(["", "  "])).toBe("Field");
    expect(shownFieldLabel({ props: { children: " " } } as never)).toBe("Field");
    expect(shownFieldLabel(["Name"])).toEqual(["Name"]);
    expect(shownFieldLabel({ props: { children: "Name" } } as never)).toEqual({ props: { children: "Name" } });
  });
});
