import { describe, expect, test } from "vitest";
import { statusMarkLabelOf } from "../src/components/console/StatusMark.tsx";

describe("ui-statusmark-padded-aria-label", () => {
  test("ui-statusmark-padded-aria-label", () => {
    expect(statusMarkLabelOf("  Open status  ")).toBe("Open status");
    expect(statusMarkLabelOf("   ")).toBeUndefined(); expect(statusMarkLabelOf(undefined)).toBeUndefined(); expect(statusMarkLabelOf("Open status")).toBe("Open status");
  });
});
