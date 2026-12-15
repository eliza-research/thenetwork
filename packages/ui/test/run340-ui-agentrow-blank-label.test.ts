import { describe, expect, test } from "vitest";
import { AgentRow } from "../src/components/AgentRow.tsx";

describe("ui-agentrow-blank-label", () => {
  test("ui-agentrow-blank-label", () => {
    const links = { prompt: "hi", skillUrl: "https://example.com/skill" } as never; expect(JSON.stringify(AgentRow({ app: "Slop" as never, links, "aria-label": "  " }))).toContain("Open your agent");
    expect(JSON.stringify(AgentRow({ app: "Slop" as never, links, "aria-label": "Agents" }))).toContain("Agents");
  });
});
