import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/DoneStep.tsx", import.meta.url), "utf8");

describe("ui-donestep-blank-lanes-href", () => {
  test("ui-donestep-blank-lanes-href", () => {
    expect(source).toContain("lanesHref.trim()");
    expect(source).toContain("DoneStep");
  });
});
