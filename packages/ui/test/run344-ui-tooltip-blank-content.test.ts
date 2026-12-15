import { describe, expect, test } from "vitest";
import { Tooltip } from "../src/components/Tooltip.tsx";

describe("ui-tooltip-blank-content", () => {
  test("ui-tooltip-blank-content", () => {
    { const child = { type: "button", props: { children: "Go" } } as never; expect(JSON.stringify(Tooltip({ content: "   ", children: child }))).toContain("Go"); expect(JSON.stringify(Tooltip({ content: "   ", children: child }))).not.toContain("Tooltip"); }
    { const child = { type: "button", props: { children: "Go" } } as never; expect(JSON.stringify(Tooltip({ content: " Hint ", children: child }))).toContain("Hint"); }
  });
});
