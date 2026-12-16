import { describe, expect, test } from "vitest";
import { toastCloseLabelOf } from "../src/components/Toast.tsx";

describe("ui-toast-padded-closelabel", () => {
  test("ui-toast-padded-closelabel", () => {
    expect(toastCloseLabelOf("  Dismiss  ")).toBe("Dismiss");
    expect(toastCloseLabelOf("Close")).toBe("Close"); expect(toastCloseLabelOf("   ")).toBe("Close"); expect(toastCloseLabelOf(undefined)).toBe("Close");
  });
});
