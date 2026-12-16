import { describe, expect, test } from "vitest";
import { dialogCloseLabelOf } from "../src/components/Dialog.tsx";

describe("ui-dialog-padded-closelabel", () => {
  test("ui-dialog-padded-closelabel", () => {
    expect(dialogCloseLabelOf("  Dismiss  ")).toBe("Dismiss");
    expect(dialogCloseLabelOf("Close")).toBe("Close"); expect(dialogCloseLabelOf("   ")).toBe("Close"); expect(dialogCloseLabelOf(undefined)).toBe("Close");
  });
});
