import { describe, expect, test } from "vitest";
import { linkLabelOf } from "../src/components/Link.tsx";

describe("ui-link-padded-aria-label", () => {
  test("ui-link-padded-aria-label", () => {
    expect(linkLabelOf("  Back home  ")).toBe("Back home");
    expect(linkLabelOf("   ")).toBeUndefined(); expect(linkLabelOf(undefined)).toBeUndefined(); expect(linkLabelOf("Back home")).toBe("Back home");
  });
});
