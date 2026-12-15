import { describe, expect, test } from "vitest";
import { RadioGroupItem } from "../src/components/RadioGroup.tsx";

describe("ui-radiogroupitem-blank-label", () => {
  test("ui-radiogroupitem-blank-label", () => {
    { expect(JSON.stringify(RadioGroupItem({ value: "a", children: "   " }))).toContain("Option"); }
    { expect(JSON.stringify(RadioGroupItem({ value: "a", children: " Yes " }))).toContain("Yes"); }
  });
});
