import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-done-padded-name", () => {
  test("ui-done-padded-name", () => {
    { const source = readFileSync(new URL("../src/components/DoneStep.tsx", import.meta.url), "utf8"); expect(source).toContain("firstName.trim()"); }
    { expect(source).toContain("DoneStep"); }
  });
});
