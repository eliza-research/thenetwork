import { describe, expect, test } from "vitest";
import { DialogTitle } from "../src/components/Dialog.tsx";

describe("ui-dialogtitle-blank-children", () => {
  test("ui-dialogtitle-blank-children", () => {
    { expect(JSON.stringify(DialogTitle({ children: "  " }))).toContain("Dialog"); expect(JSON.stringify(DialogTitle({}))).toContain("Dialog"); }
    { expect(JSON.stringify(DialogTitle({ children: "Remove member" }))).toContain("Remove member"); }
  });
});
