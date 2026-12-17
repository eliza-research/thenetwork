import { describe, expect, test } from "vitest";
import { selectItemLabelOf } from "../src/components/Select.tsx";

describe("ui-selectitem-padded-aria-label", () => {
  test("ui-selectitem-padded-aria-label", () => {
    expect(selectItemLabelOf("  City option  ")).toBe("City option");
    expect(selectItemLabelOf("   ")).toBeUndefined(); expect(selectItemLabelOf(undefined)).toBeUndefined(); expect(selectItemLabelOf("City option")).toBe("City option");
  });
});
