import { describe, expect, test } from "vitest";
import { inputTypeOf, inputAutocompleteOf } from "../src/components/Input.tsx";

describe("ui-input-padded-type-autocomplete", () => {
  test("ui-input-padded-type-autocomplete", () => {
    expect(inputTypeOf("  email  ")).toBe("email"); expect(inputAutocompleteOf("  email  ")).toBe("email");
    expect(inputTypeOf("   ")).toBe("text"); expect(inputTypeOf(undefined)).toBe("text"); expect(inputAutocompleteOf("   ")).toBeUndefined();
  });
});
