import { describe, expect, test } from "vitest";
import { tabsTriggerLabelOf } from "../src/components/Tabs.tsx";

describe("ui-tabstrigger-padded-label", () => {
  test("ui-tabstrigger-padded-label", () => {
    expect(tabsTriggerLabelOf("  Overview  ")).toBe("Overview");
    expect(tabsTriggerLabelOf("Overview")).toBe("Overview"); expect(tabsTriggerLabelOf("History")).toBe("History");
  });
});
