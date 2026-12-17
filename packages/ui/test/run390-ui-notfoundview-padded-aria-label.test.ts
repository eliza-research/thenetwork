import { describe, expect, test } from "vitest";
import { notFoundViewLabelOf } from "../src/components/NotFoundView.tsx";

describe("ui-notfoundview-padded-aria-label", () => {
  test("ui-notfoundview-padded-aria-label", () => {
    expect(notFoundViewLabelOf("  Missing page  ")).toBe("Missing page");
    expect(notFoundViewLabelOf("   ")).toBeUndefined(); expect(notFoundViewLabelOf(undefined)).toBeUndefined(); expect(notFoundViewLabelOf("Missing page")).toBe("Missing page");
  });
});
