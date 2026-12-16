import { describe, expect, test } from "vitest";
import { inputPlaceholderOf } from "../src/components/Input.tsx";

describe("ui-input-padded-placeholder", () => {
  test("ui-input-padded-placeholder", () => {
    expect(inputPlaceholderOf("  Your name  ")).toBe("Your name");
    expect(inputPlaceholderOf("Your name")).toBe("Your name"); expect(inputPlaceholderOf("   ")).toBeUndefined(); expect(inputPlaceholderOf(undefined)).toBeUndefined();
  });
});
