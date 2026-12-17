import { describe, expect, test } from "vitest";
import { phoneAutocompleteOf } from "../src/components/PhoneInput.tsx";

describe("ui-phoneinput-padded-autocomplete", () => {
  test("ui-phoneinput-padded-autocomplete", () => {
    expect(phoneAutocompleteOf("  tel-national  ")).toBe("tel-national");
    expect(phoneAutocompleteOf("   ")).toBe("tel"); expect(phoneAutocompleteOf(undefined)).toBe("tel"); expect(phoneAutocompleteOf("tel")).toBe("tel");
  });
});
