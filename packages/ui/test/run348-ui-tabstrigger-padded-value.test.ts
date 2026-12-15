import { describe, expect, test } from "vitest";
import { TabsTrigger } from "../src/components/Tabs.tsx";

describe("ui-tabstrigger-padded-value", () => {
  test("ui-tabstrigger-padded-value", () => {
    { expect(JSON.stringify(TabsTrigger({ value: "  details  ", children: "Details" }))).toContain("\"value\":\"details\""); }
    { expect(JSON.stringify(TabsTrigger({ value: "details", children: "Details" }))).toContain("\"value\":\"details\""); }
  });
});
