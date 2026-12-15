import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-tokenprompt-blank-title", () => {
  test("ui-tokenprompt-blank-title", () => {
    { const source = readFileSync(new URL("../src/components/console/TokenPrompt.tsx", import.meta.url), "utf8"); expect(source).toContain("const heading = typeof title === \"string\" && title.trim() ? title : null;"); }
    { expect(source).toContain("TokenPrompt"); }
  });
});
