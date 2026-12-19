import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../src/components/Tabs.tsx";

const view = (label?: string) => (
  <Tabs defaultValue="a">
    <TabsList aria-label={label}>
      <TabsTrigger value="a">First</TabsTrigger>
    </TabsList>
    <TabsContent value="a">Panel</TabsContent>
  </Tabs>
);

describe("TabsList", () => {
  test("a blank aria-label carries no empty name", () => {
    for (const label of ["", "   "]) {
      expect(renderToStaticMarkup(view(label))).not.toContain("aria-label");
    }
  });
  test("a real aria-label still names the list, trimmed", () => {
    expect(renderToStaticMarkup(view("  Views  "))).toContain('aria-label="Views"');
  });
});
