import { describe, expect, test } from "vitest";
import { popoverContentLabelOf } from "../src/components/Popover.tsx";

describe("ui-popovercontent-padded-aria-label", () => {
  test("ui-popovercontent-padded-aria-label", () => {
    expect(popoverContentLabelOf("  More options  ")).toBe("More options");
    expect(popoverContentLabelOf("   ")).toBeUndefined(); expect(popoverContentLabelOf(undefined)).toBeUndefined(); expect(popoverContentLabelOf("More options")).toBe("More options");
  });
});
