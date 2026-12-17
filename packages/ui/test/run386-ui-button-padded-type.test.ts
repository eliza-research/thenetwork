import { describe, expect, test } from "vitest";
import { buttonTypeOf } from "../src/components/Button.tsx";

describe("ui-button-padded-type", () => {
  test("ui-button-padded-type", () => {
    expect(buttonTypeOf("  reset  ")).toBe("reset"); expect(buttonTypeOf("  submit  ")).toBe("submit");
    expect(buttonTypeOf("   ")).toBe("button"); expect(buttonTypeOf(undefined)).toBe("button"); expect(buttonTypeOf("button")).toBe("button");
  });
});
