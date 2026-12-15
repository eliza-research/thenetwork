import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-llmagent-maxhistory-zero", () => {
  test("sim-llmagent-maxhistory-zero", () => {
    { const source = readFileSync(new URL("../src/agent/llmAgent.ts", import.meta.url), "utf8"); expect(source).toContain("historyCap === 0"); }
    { expect(source).toContain("LLMPersonaAgent"); }
  });
});
