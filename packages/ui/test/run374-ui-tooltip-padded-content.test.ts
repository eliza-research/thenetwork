import { describe, expect, test } from "vitest";
import { tooltipContentOf } from "../src/components/Tooltip.tsx";

describe("ui-tooltip-padded-content", () => {
  test("ui-tooltip-padded-content", () => {
    expect(tooltipContentOf("  Details  ")).toBe("Details");
    expect(tooltipContentOf("Details")).toBe("Details"); expect(tooltipContentOf("History")).toBe("History");
  });
});
