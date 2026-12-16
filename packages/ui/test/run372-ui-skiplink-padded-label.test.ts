import { describe, expect, test } from "vitest";
import { skipLinkLabelOf } from "../src/components/SkipLink.tsx";

describe("ui-skiplink-padded-label", () => {
  test("ui-skiplink-padded-label", () => {
    expect(skipLinkLabelOf("  Skip to content  ")).toBe("Skip to content");
    expect(skipLinkLabelOf("Skip to content")).toBe("Skip to content"); expect(skipLinkLabelOf("   ")).toBe("Skip to main content");
  });
});
