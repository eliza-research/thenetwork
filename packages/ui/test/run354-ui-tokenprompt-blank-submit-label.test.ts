import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-tokenprompt-blank-submit-label", () => {
  test("ui-tokenprompt-blank-submit-label", () => {
    { const source = readFileSync(new URL("../src/components/console/TokenPrompt.tsx", import.meta.url), "utf8"); expect(source).toContain("const submitText = submitLabel.trim()"); expect(source).toContain("{submitText}"); }
    { const source = readFileSync(new URL("../src/components/console/TokenPrompt.tsx", import.meta.url), "utf8"); expect(source).toContain("Token required"); }
  });
});
