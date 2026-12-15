import { describe, expect, test } from "vitest";
import { DialogContent } from "../src/components/Dialog.tsx";

describe("ui-dialog-blank-closelabel", () => {
  test("ui-dialog-blank-closelabel", () => {
    { expect(JSON.stringify(DialogContent({ closeLabel: "   ", children: "Hi" }))).toContain("\"aria-label\":\"Close\""); }
    { expect(JSON.stringify(DialogContent({ closeLabel: " Dismiss ", children: "Hi" }))).toContain("\"aria-label\":\"Dismiss\""); }
  });
});
