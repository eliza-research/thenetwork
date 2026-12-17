import { describe, expect, test } from "vitest";
import { statusRowLabelOf } from "../src/components/console/StatusRow.tsx";

describe("ui-statusrow-padded-aria-label", () => {
  test("ui-statusrow-padded-aria-label", () => {
    expect(statusRowLabelOf("  Panel status  ")).toBe("Panel status");
    expect(statusRowLabelOf("   ")).toBeUndefined(); expect(statusRowLabelOf(undefined)).toBeUndefined(); expect(statusRowLabelOf("Panel status")).toBe("Panel status");
  });
});
