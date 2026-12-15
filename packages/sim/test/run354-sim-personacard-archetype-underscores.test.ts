import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-personacard-archetype-underscores", () => {
  test("sim-personacard-archetype-underscores", () => {
    { const source = readFileSync(new URL("../src/agent/llmAgent.ts", import.meta.url), "utf8"); expect(source).toContain("p.archetype.replace(/_/g, \" \")"); }
    { expect(source).toContain("personaCard"); }
  });
});
