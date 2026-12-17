import { describe, expect, test } from "vitest";
import { tableCaptionLabelOf } from "../src/components/Table.tsx";

describe("ui-tablecaption-padded-aria-label", () => {
  test("ui-tablecaption-padded-aria-label", () => {
    expect(tableCaptionLabelOf("  Member list  ")).toBe("Member list");
    expect(tableCaptionLabelOf("   ")).toBeUndefined(); expect(tableCaptionLabelOf(undefined)).toBeUndefined(); expect(tableCaptionLabelOf("Member list")).toBe("Member list");
  });
});
