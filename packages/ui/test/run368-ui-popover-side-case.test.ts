import { describe, expect, test } from "vitest";
import { popoverSideOf } from "../src/components/Popover.tsx";

describe("ui-popover-side-case", () => {
  test("ui-popover-side-case", () => {
    expect(popoverSideOf(" LEFT ")).toBe("left"); expect(popoverSideOf("TOP")).toBe("top");
    expect(popoverSideOf("bottom")).toBe("bottom"); expect(popoverSideOf(undefined)).toBeUndefined(); expect(popoverSideOf("diagonal")).toBeUndefined();
  });
});
