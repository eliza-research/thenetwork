import { describe, expect, test } from "vitest";
import { Toast } from "../src/components/Toast.tsx";

describe("ui-toast-blank-children", () => {
  test("ui-toast-blank-children", () => {
    { expect(Toast({ children: "   ", onDismiss: () => {} })).toBeNull(); expect(Toast({ children: "" })).toBeNull(); }
    { expect(JSON.stringify(Toast({ children: "Saved" }))).toContain("Saved"); }
  });
});
