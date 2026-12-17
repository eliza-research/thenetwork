import { describe, expect, test } from "vitest";
import { popoverLabelledByOf } from "../src/components/Popover.tsx";

describe("ui-popover-padded-aria-labelledby", () => {
  test("ui-popover-padded-aria-labelledby", () => {
    expect(popoverLabelledByOf("  popover-title  ")).toBe("popover-title");
    expect(popoverLabelledByOf("   ")).toBeUndefined(); expect(popoverLabelledByOf(undefined)).toBeUndefined(); expect(popoverLabelledByOf("popover-title")).toBe("popover-title");
  });
});
