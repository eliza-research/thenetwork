import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/DoneStep.tsx", import.meta.url), "utf8");

describe("ui-done-padded-name", () => {
  test("ui-done-padded-name", () => {
    expect(source).toContain("firstName.trim()");
    expect(source).toContain("DoneStep");
  });
});
