import { describe, expect, test } from "vitest";
import { radioValueOf } from "../src/components/RadioGroup.tsx";

describe("ui-radioitem-padded-value", () => {
  test("ui-radioitem-padded-value", () => {
    expect(radioValueOf("  weekly  ")).toBe("weekly");
    expect(radioValueOf("   ")).toBe(""); expect(radioValueOf("weekly")).toBe("weekly");
    expect(radioValueOf("  weekly  ")).toBe(radioValueOf("weekly"));
    expect(radioValueOf(null)).toBeNull();
  });
});
