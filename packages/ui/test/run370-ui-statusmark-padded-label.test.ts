import { describe, expect, test } from "vitest";
import { statusMarkLabelOf } from "../src/components/console/StatusMark.tsx";

describe("ui-statusmark-padded-label", () => {
  test("ui-statusmark-padded-label", () => {
    expect(statusMarkLabelOf("  Open  ")).toBe("Open");
    expect(statusMarkLabelOf("Open")).toBe("Open"); expect(statusMarkLabelOf("Merged")).toBe("Merged");
  });
});
