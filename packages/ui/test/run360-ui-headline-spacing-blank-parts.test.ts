import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-headline-spacing-blank-parts", () => {
  test("ui-headline-spacing-blank-parts", () => {
    { const source = readFileSync(new URL("../src/components/Headline.tsx", import.meta.url), "utf8"); expect(source).toContain("markText"); }
    { expect(source).toContain("Headline"); }
  });
});
