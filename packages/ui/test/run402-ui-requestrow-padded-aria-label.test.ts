import { describe, expect, test } from "vitest";
import { requestRowLabelOf } from "../src/components/console/RequestRow.tsx";

describe("ui-requestrow-padded-aria-label", () => {
  test("ui-requestrow-padded-aria-label", () => {
    expect(requestRowLabelOf("  Member request  ")).toBe("Member request");
    expect(requestRowLabelOf("   ")).toBeUndefined(); expect(requestRowLabelOf(undefined)).toBeUndefined(); expect(requestRowLabelOf("Member request")).toBe("Member request");
  });
});
