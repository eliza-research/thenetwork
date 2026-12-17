import { describe, expect, test } from "vitest";
import { inputModeOf, inputEnterKeyHintOf } from "../src/components/Input.tsx";

describe("ui-input-padded-inputmode-enterkeyhint", () => {
  test("ui-input-padded-inputmode-enterkeyhint", () => {
    expect(inputModeOf("  numeric  ")).toBe("numeric"); expect(inputEnterKeyHintOf("  search  ")).toBe("search");
    expect(inputModeOf("   ")).toBeUndefined(); expect(inputModeOf(undefined)).toBeUndefined(); expect(inputEnterKeyHintOf("   ")).toBeUndefined();
    expect(inputModeOf("  numericc ")).toBeUndefined(); expect(inputModeOf("  bogus ")).toBeUndefined(); expect(inputEnterKeyHintOf("  submit ")).toBeUndefined(); expect(inputModeOf("  NUMERIC ")).toBe("numeric"); expect(inputEnterKeyHintOf("  Send ")).toBe("send"); expect(inputModeOf("tel")).toBe("tel"); expect(inputEnterKeyHintOf("previous")).toBe("previous");
  });
});
