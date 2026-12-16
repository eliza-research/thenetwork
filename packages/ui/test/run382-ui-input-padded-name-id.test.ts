import { describe, expect, test } from "vitest";
import { inputFieldOf } from "../src/components/Input.tsx";

describe("ui-input-padded-name-id", () => {
  test("ui-input-padded-name-id", () => {
    expect(inputFieldOf("  email  ")).toBe("email"); expect(inputFieldOf("  email-field  ")).toBe("email-field");
    expect(inputFieldOf("   ")).toBeUndefined(); expect(inputFieldOf(undefined)).toBeUndefined(); expect(inputFieldOf("email")).toBe("email");
  });
});
