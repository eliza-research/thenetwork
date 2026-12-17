import { describe, expect, test } from "vitest";
import { buttonFieldOf } from "../src/components/Button.tsx";

describe("ui-button-padded-name-value", () => {
  test("ui-button-padded-name-value", () => {
    expect(buttonFieldOf("  decision  ")).toBe("decision"); expect(buttonFieldOf("  open  ")).toBe("open");
    expect(buttonFieldOf("   ")).toBeUndefined(); expect(buttonFieldOf(undefined)).toBeUndefined(); expect(buttonFieldOf("decision")).toBe("decision");
    expect(buttonFieldOf(42)).toBe(42); expect(buttonFieldOf(["a", "b"])).toEqual(["a", "b"]);
  });
});
