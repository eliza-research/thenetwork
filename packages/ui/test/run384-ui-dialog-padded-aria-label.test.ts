import { describe, expect, test } from "vitest";
import { dialogLabelOf } from "../src/components/Dialog.tsx";

describe("ui-dialog-padded-aria-label", () => {
  test("ui-dialog-padded-aria-label", () => {
    expect(dialogLabelOf("  Confirm  ")).toBe("Confirm");
    expect(dialogLabelOf("   ")).toBeUndefined(); expect(dialogLabelOf(undefined)).toBeUndefined(); expect(dialogLabelOf("Confirm")).toBe("Confirm");
  });
});
