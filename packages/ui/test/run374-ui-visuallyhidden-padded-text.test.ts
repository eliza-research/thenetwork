import { describe, expect, test } from "vitest";
import { visuallyHiddenTextOf } from "../src/components/VisuallyHidden.tsx";

describe("ui-visuallyhidden-padded-text", () => {
  test("ui-visuallyhidden-padded-text", () => {
    expect(visuallyHiddenTextOf("  Members  ")).toBe("Members");
    expect(visuallyHiddenTextOf("Members")).toBe("Members"); expect(visuallyHiddenTextOf("Cases")).toBe("Cases");
  });
});
