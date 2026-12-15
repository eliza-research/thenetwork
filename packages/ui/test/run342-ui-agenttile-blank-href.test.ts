import { describe, expect, test } from "vitest";
import { AgentTile } from "../src/components/AgentTile.tsx";

describe("ui-agenttile-blank-href", () => {
  test("ui-agenttile-blank-href", () => {
    { const out = JSON.stringify(AgentTile({ agent: "Claude", href: "   " })); expect(out).toContain("\"type\":\"button\""); expect(out).not.toContain("\"type\":\"a\""); }
    { expect(JSON.stringify(AgentTile({ agent: "Claude", href: " https://example.com " }))).toContain("\"href\":\"https://example.com\""); }
  });
});
