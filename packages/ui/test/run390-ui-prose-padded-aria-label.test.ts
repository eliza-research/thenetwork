import { describe, expect, test } from "vitest";
import { proseLabelOf, proseRoleOf } from "../src/components/Prose.tsx";

describe("ui-prose-padded-aria-label", () => {
  test("ui-prose-padded-aria-label", () => {
    expect(proseLabelOf("  Legal text  ")).toBe("Legal text");
    expect(proseLabelOf("   ")).toBeUndefined(); expect(proseLabelOf(undefined)).toBeUndefined(); expect(proseLabelOf("Legal text")).toBe("Legal text");
    expect(proseRoleOf("  Legal text  ", undefined)).toBe("region"); expect(proseRoleOf("   ", undefined)).toBeUndefined(); expect(proseRoleOf(undefined, undefined)).toBeUndefined(); expect(proseRoleOf("  Legal text  ", "note")).toBe("note");
  });
});
