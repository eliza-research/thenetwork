import { describe, expect, test } from "vitest";
import { legendItemLabelOf } from "../src/components/console/Legend.tsx";

describe("ui-legenditem-padded-label", () => {
  test("ui-legenditem-padded-label", () => {
    expect(legendItemLabelOf("  Members  ")).toBe("Members");
    expect(legendItemLabelOf("Members")).toBe("Members"); expect(legendItemLabelOf("Open PRs")).toBe("Open PRs");
    expect(legendItemLabelOf("   ")).toBe("Layer"); expect(legendItemLabelOf("")).toBe("Layer");
  });
});
