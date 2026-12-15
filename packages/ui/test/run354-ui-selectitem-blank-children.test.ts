import { describe, expect, test } from "vitest";
import { SelectItem } from "../src/components/Select.tsx";

describe("ui-selectitem-blank-children", () => {
  test("ui-selectitem-blank-children", () => {
    { expect(JSON.stringify(SelectItem({ value: "austin", children: "  " }))).toContain("austin"); }
    { expect(JSON.stringify(SelectItem({ value: "austin", children: "Austin" }))).toContain("Austin"); }
  });
});
