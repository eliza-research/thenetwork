import { describe, expect, test } from "vitest";
import { selectAriaOf } from "../src/components/Select.tsx";

describe("ui-select-padded-aria-props", () => {
  test("ui-select-padded-aria-props", () => {
    expect(selectAriaOf("  City  ")).toBe("City"); expect(selectAriaOf("  city-label  ")).toBe("city-label");
    expect(selectAriaOf("   ")).toBeUndefined(); expect(selectAriaOf(undefined)).toBeUndefined(); expect(selectAriaOf("City")).toBe("City");
  });
});
