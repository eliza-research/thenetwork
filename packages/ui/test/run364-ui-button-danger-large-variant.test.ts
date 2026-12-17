import { describe, expect, test } from "vitest";
import { normalizedButtonSize, normalizedButtonVariant } from "../src/components/Button.tsx";

describe("ui-button-danger-large-variant", () => {
  test("ui-button-danger-large-variant", () => {
    expect(normalizedButtonVariant("danger")).toBe("destructive");
    expect(normalizedButtonVariant("Danger")).toBe("destructive");
    expect(normalizedButtonVariant(" default ")).toBe("primary");
    expect(normalizedButtonVariant("primary")).toBe("primary");
    expect(normalizedButtonSize("large")).toBe("lg");
    expect(normalizedButtonSize(" large ")).toBe("lg");
    expect(normalizedButtonSize("Small")).toBe("sm");
    expect(normalizedButtonSize("medium")).toBe("md");
    expect(normalizedButtonVariant(undefined)).toBeUndefined();
    expect(normalizedButtonSize(null)).toBeNull();
  });
});
