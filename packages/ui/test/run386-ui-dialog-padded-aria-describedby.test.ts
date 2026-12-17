import { describe, expect, test } from "vitest";
import { dialogDescribedByOf } from "../src/components/Dialog.tsx";

describe("ui-dialog-padded-aria-describedby", () => {
  test("ui-dialog-padded-aria-describedby", () => {
    expect(dialogDescribedByOf("  dialog-note  ")).toBe("dialog-note");
    expect(dialogDescribedByOf("   ")).toBeUndefined(); expect(dialogDescribedByOf(undefined)).toBeUndefined(); expect(dialogDescribedByOf("dialog-note")).toBe("dialog-note");
  });
});
