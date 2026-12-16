import { describe, expect, test } from "vitest";
import { tooltipAlignOf } from "../src/components/Tooltip.tsx";

describe("ui-tooltip-align-case", () => {
  test("ui-tooltip-align-case", () => {
    expect(tooltipAlignOf(" END ")).toBe("end"); expect(tooltipAlignOf("START")).toBe("start");
    expect(tooltipAlignOf("center")).toBe("center"); expect(tooltipAlignOf(undefined)).toBeUndefined(); expect(tooltipAlignOf("middle")).toBeUndefined();
  });
});
