import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/PromptCopy.tsx", import.meta.url), "utf8");

describe("ui-promptcopy-padded-prompt", () => {
  test("ui-promptcopy-padded-prompt", () => {
    expect(source).toContain("prompt.trim()");
    expect(source).toContain("PromptCopy");
  });
});
