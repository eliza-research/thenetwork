import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-inspectorsection-blank-title", () => {
  test("ui-inspectorsection-blank-title", () => {
    { const source = readFileSync(new URL("../src/components/console/InspectorSection.tsx", import.meta.url), "utf8"); expect(source).toContain("const heading = typeof title === \"string\" && !title.trim() ? \"Section\" : title;"); }
    { expect(source).toContain("InspectorSection"); }
  });
});
