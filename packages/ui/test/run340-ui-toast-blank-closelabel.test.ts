import { describe, expect, test } from "vitest";
import { Toast } from "../src/components/Toast.tsx";

describe("ui-toast-blank-closelabel", () => {
  test("ui-toast-blank-closelabel", () => {
    expect(JSON.stringify(Toast({ onDismiss: () => {}, closeLabel: "  ", children: "Saved" }))).toContain("Close");
    expect(JSON.stringify(Toast({ onDismiss: () => {}, closeLabel: "Dismiss", children: "Saved" }))).toContain("Dismiss");
  });
});
