import { describe, expect, test } from "vitest";
import { toasterLabelOf } from "../src/components/Toast.tsx";

describe("ui-toaster-padded-aria-label", () => {
  test("ui-toaster-padded-aria-label", () => {
    expect(toasterLabelOf("  Notifications  ")).toBe("Notifications");
    expect(toasterLabelOf("   ")).toBeUndefined(); expect(toasterLabelOf(undefined)).toBeUndefined(); expect(toasterLabelOf("Notifications")).toBe("Notifications");
  });
});
