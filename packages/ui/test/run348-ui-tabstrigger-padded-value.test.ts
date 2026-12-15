import { describe, expect, test } from "vitest";
import { Tabs, TabsContent, TabsTrigger } from "../src/components/Tabs.tsx";

describe("ui-tabstrigger-padded-value", () => {
  test("ui-tabstrigger-padded-value", () => {
    { expect(JSON.stringify(TabsTrigger({ value: "  details  ", children: "Details" }))).toContain("\"value\":\"details\""); }
    { expect(JSON.stringify(TabsTrigger({ value: "details", children: "Details" }))).toContain("\"value\":\"details\""); }
  });
  test("run350 follow-up", () => {
    expect(JSON.stringify(TabsContent({ value: "  details  ", children: "Panel" }))).toContain("\"value\":\"details\"");
    expect(JSON.stringify(Tabs({ value: "  details  ", children: "x" }))).toContain("\"value\":\"details\"");
  });
});

