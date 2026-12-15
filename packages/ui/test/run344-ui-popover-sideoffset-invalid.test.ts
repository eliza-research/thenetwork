import { describe, expect, test } from "vitest";
import { PopoverContent } from "../src/components/Popover.tsx";

describe("ui-popover-sideoffset-invalid", () => {
  test("ui-popover-sideoffset-invalid", () => {
    { expect(JSON.stringify(PopoverContent({ sideOffset: Number.NaN, children: "Hi" }))).toContain("\"sideOffset\":4"); expect(JSON.stringify(PopoverContent({ sideOffset: -3, children: "Hi" }))).toContain("\"sideOffset\":0"); }
    { expect(JSON.stringify(PopoverContent({ sideOffset: 8, children: "Hi" }))).toContain("\"sideOffset\":8"); }
  });
});
