import { describe, expect, test } from "vitest";
import { toastMessageOf } from "../src/components/Toast.tsx";

describe("ui-toast-padded-message", () => {
  test("ui-toast-padded-message", () => {
    expect(toastMessageOf("  Saved  ")).toBe("Saved");
    expect(toastMessageOf("Saved")).toBe("Saved"); expect(toastMessageOf("Sent")).toBe("Sent");
  });
});
