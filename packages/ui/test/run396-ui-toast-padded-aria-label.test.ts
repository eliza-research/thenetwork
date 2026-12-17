import { describe, expect, test } from "vitest";
import { toastLabelOf, toastRoleOf } from "../src/components/Toast.tsx";

describe("ui-toast-padded-aria-label", () => {
  test("ui-toast-padded-aria-label", () => {
    expect(toastLabelOf("  Saved note  ")).toBe("Saved note"); expect(toastRoleOf("Saved note", undefined)).toBe("region"); expect(toastRoleOf("   ", undefined)).toBeUndefined(); expect(toastRoleOf("Saved note", "group")).toBe("group");
    expect(toastLabelOf("   ")).toBeUndefined(); expect(toastLabelOf(undefined)).toBeUndefined(); expect(toastLabelOf("Saved note")).toBe("Saved note");
  });
});
