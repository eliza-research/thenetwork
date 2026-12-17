import { describe, expect, test } from "vitest";
import { statusLineLabelOf } from "../src/components/StatusLine.tsx";

describe("ui-statusline-padded-aria-label", () => {
  test("ui-statusline-padded-aria-label", () => {
    expect(statusLineLabelOf("  Next step  ")).toBe("Next step");
    expect(statusLineLabelOf("   ")).toBeUndefined(); expect(statusLineLabelOf(undefined)).toBeUndefined(); expect(statusLineLabelOf("Next step")).toBe("Next step");
  });
});
