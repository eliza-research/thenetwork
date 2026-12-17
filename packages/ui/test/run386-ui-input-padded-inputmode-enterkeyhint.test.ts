import { describe, expect, test } from "vitest";
import { inputModeOf, inputEnterKeyHintOf } from "../src/components/Input.tsx";

describe("ui-input-padded-inputmode-enterkeyhint", () => {
  test("ui-input-padded-inputmode-enterkeyhint", () => {
    expect(inputModeOf("  numeric  ")).toBe("numeric"); expect(inputEnterKeyHintOf("  search  ")).toBe("search");
    expect(inputModeOf("   ")).toBeUndefined(); expect(inputModeOf(undefined)).toBeUndefined(); expect(inputEnterKeyHintOf("   ")).toBeUndefined();
  });
});
