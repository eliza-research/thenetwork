import { describe, expect, test } from "vitest";
import { alertLabelOf } from "../src/components/Alert.tsx";

describe("ui-alert-padded-aria-label", () => {
  test("ui-alert-padded-aria-label", () => {
    expect(alertLabelOf("  Saved  ")).toBe("Saved");
    expect(alertLabelOf("   ")).toBeUndefined(); expect(alertLabelOf(undefined)).toBeUndefined(); expect(alertLabelOf("Saved")).toBe("Saved");
  });
});
