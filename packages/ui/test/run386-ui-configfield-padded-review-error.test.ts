import { describe, expect, test } from "vitest";
import { configTextOf } from "../src/components/console/ConfigField.tsx";

describe("ui-configfield-padded-review-error", () => {
  test("ui-configfield-padded-review-error", () => {
    expect(configTextOf("  weekly  ")).toBe("weekly"); expect(configTextOf("  refused  ")).toBe("refused");
    expect(configTextOf("   ")).toBeUndefined(); expect(configTextOf(undefined)).toBeUndefined(); expect(configTextOf("weekly")).toBe("weekly");
  });
});
