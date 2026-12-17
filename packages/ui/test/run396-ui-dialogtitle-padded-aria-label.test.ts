import { describe, expect, test } from "vitest";
import { dialogTitleLabelOf } from "../src/components/Dialog.tsx";

describe("ui-dialogtitle-padded-aria-label", () => {
  test("ui-dialogtitle-padded-aria-label", () => {
    expect(dialogTitleLabelOf("  Confirm  ")).toBe("Confirm");
    expect(dialogTitleLabelOf("   ")).toBeUndefined(); expect(dialogTitleLabelOf(undefined)).toBeUndefined(); expect(dialogTitleLabelOf("Confirm")).toBe("Confirm");
  });
});
