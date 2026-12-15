import { describe, expect, test } from "vitest";
import { TabsTrigger } from "../src/components/Tabs.tsx";

describe("ui-tabstrigger-blank-children", () => {
  test("ui-tabstrigger-blank-children", () => {
    { expect(JSON.stringify(TabsTrigger({ value: "members", children: " " }))).toContain("members"); }
    { expect(JSON.stringify(TabsTrigger({ value: "members", children: "Members" }))).toContain("Members"); }
  });
});
