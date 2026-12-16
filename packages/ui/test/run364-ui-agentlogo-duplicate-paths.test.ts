import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/AgentLogo.tsx", import.meta.url), "utf8");

describe("ui-agentlogo-duplicate-paths", () => {
  test("ui-agentlogo-duplicate-paths", () => {
    expect(source).toContain("new Set(drawing.paths)");
    expect(source).toContain("AgentLogo");
  });
});
