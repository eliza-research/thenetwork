import { describe, expect, test } from "vitest";
import { skipLinkLabelOf } from "../src/components/SkipLink.tsx";

describe("ui-skiplink-padded-aria-label", () => {
  test("ui-skiplink-padded-aria-label", () => {
    expect(skipLinkLabelOf("  Skip ahead  ")).toBe("Skip ahead");
    expect(skipLinkLabelOf("   ")).toBeUndefined(); expect(skipLinkLabelOf(undefined)).toBeUndefined(); expect(skipLinkLabelOf("Skip ahead")).toBe("Skip ahead");
  });
});
