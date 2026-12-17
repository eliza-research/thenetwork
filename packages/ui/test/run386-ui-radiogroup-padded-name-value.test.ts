import { describe, expect, test } from "vitest";
import { radioGroupFieldOf } from "../src/components/RadioGroup.tsx";

describe("ui-radiogroup-padded-name-value", () => {
  test("ui-radiogroup-padded-name-value", () => {
    expect(radioGroupFieldOf("  cadence  ")).toBe("cadence"); expect(radioGroupFieldOf("  weekly  ")).toBe("weekly");
    expect(radioGroupFieldOf("   ")).toBeUndefined(); expect(radioGroupFieldOf(undefined)).toBeUndefined(); expect(radioGroupFieldOf("weekly")).toBe("weekly");
  });
});
