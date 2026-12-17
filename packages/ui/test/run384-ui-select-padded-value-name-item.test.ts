import { describe, expect, test } from "vitest";
import { selectValueOf } from "../src/components/Select.tsx";

describe("ui-select-padded-value-name-item", () => {
  test("ui-select-padded-value-name-item", () => {
    expect(selectValueOf("  weekly  ")).toBe("weekly"); expect(selectValueOf("  cadence  ")).toBe("cadence");
    expect(selectValueOf("  ")).toBe("  "); expect(selectValueOf(undefined)).toBeUndefined(); expect(selectValueOf("weekly")).toBe("weekly");
    expect(selectValueOf("   ")).toBe("   "); expect(selectValueOf("")).toBeUndefined();
  });
});
