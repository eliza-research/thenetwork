import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/AgentTile.tsx", import.meta.url), "utf8");

describe("ui-agenttile-padded-href", () => {
  test("ui-agenttile-padded-href", () => {
    { expect(source).toContain("href.trim()"); }
    { expect(source).toContain("AgentTile"); }
  });
});
