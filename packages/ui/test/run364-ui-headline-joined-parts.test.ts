import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Headline.tsx", import.meta.url), "utf8");

describe("ui-headline-joined-parts", () => {
  test("ui-headline-joined-parts", () => {
    expect(source).toContain("lead.trim()");
    expect(source).toContain("Headline");
  });
});
