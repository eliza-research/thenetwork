import { describe, expect, test } from "vitest";
import { AgentLogo } from "../src/components/AgentLogo.tsx";

describe("ui-agentlogo-blank-label", () => {
  test("ui-agentlogo-blank-label", () => {
    { expect(JSON.stringify(AgentLogo({ agent: "Claude", "aria-label": "   " }))).toContain("\"aria-label\":\"Claude\""); }
    { expect(JSON.stringify(AgentLogo({ agent: "Claude" }))).toContain("\"aria-label\":\"Claude\""); expect(JSON.stringify(AgentLogo({ agent: "Claude", "aria-label": "Claude logo" }))).toContain("Claude logo"); }
  });
});
