import { describe, expect, test } from "vitest";
import { ConfigField } from "../src/components/console/ConfigField.tsx";

describe("ui-configfield-blank-error", () => {
  test("ui-configfield-blank-error", () => {
    { const el = ConfigField({ control: "AdminOnlyNote", phase: "ConfigIdle" as never, matchingOn: false, canPress: false, canConfirm: false, onPress: () => {}, onConfirm: () => {}, error: "   " }); expect(JSON.stringify(el)).not.toContain("alert"); }
    { const el = ConfigField({ control: "AdminOnlyNote", phase: "ConfigIdle" as never, matchingOn: false, canPress: false, canConfirm: false, onPress: () => {}, onConfirm: () => {}, error: "Save refused" }); expect(JSON.stringify(el)).toContain("Save refused"); }
  });
});
