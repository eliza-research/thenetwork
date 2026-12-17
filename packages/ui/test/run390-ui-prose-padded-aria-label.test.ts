import { describe, expect, test } from "vitest";
import { proseLabelOf } from "../src/components/Prose.tsx";

describe("ui-prose-padded-aria-label", () => {
  test("ui-prose-padded-aria-label", () => {
    expect(proseLabelOf("  Legal text  ")).toBe("Legal text");
    expect(proseLabelOf("   ")).toBeUndefined(); expect(proseLabelOf(undefined)).toBeUndefined(); expect(proseLabelOf("Legal text")).toBe("Legal text");
  });
});
