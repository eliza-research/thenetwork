import { describe, expect, test } from "vitest";
import { inputLabelOf } from "../src/components/Input.tsx";

describe("ui-input-padded-aria-label", () => {
  test("ui-input-padded-aria-label", () => {
    expect(inputLabelOf("  Search members  ")).toBe("Search members");
    expect(inputLabelOf("   ")).toBeUndefined(); expect(inputLabelOf(undefined)).toBeUndefined(); expect(inputLabelOf("Search members")).toBe("Search members");
  });
});
