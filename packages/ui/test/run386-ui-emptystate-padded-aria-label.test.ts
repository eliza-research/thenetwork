import { describe, expect, test } from "vitest";
import { emptyStateLabelOf } from "../src/components/EmptyState.tsx";

describe("ui-emptystate-padded-aria-label", () => {
  test("ui-emptystate-padded-aria-label", () => {
    expect(emptyStateLabelOf("  No members  ")).toBe("No members");
    expect(emptyStateLabelOf("   ")).toBeUndefined(); expect(emptyStateLabelOf(undefined)).toBeUndefined(); expect(emptyStateLabelOf("No members")).toBe("No members");
  });
});
