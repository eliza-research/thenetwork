import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/Headline.tsx", import.meta.url), "utf8");

describe("ui-headline-spacing-blank-parts", () => {
  test("ui-headline-spacing-blank-parts", () => {
    expect(source).toContain("markText");
    expect(source).toContain("Headline");
    expect(source).toContain("leadText || markText");
  });
});
