import { describe, expect, test } from "vitest";
import { agentTileLabelOf } from "../src/components/AgentTile.tsx";

describe("ui-agenttile-padded-aria-label", () => {
  test("ui-agenttile-padded-aria-label", () => {
    expect(agentTileLabelOf("  Open in ChatGPT  ")).toBe("Open in ChatGPT");
    expect(agentTileLabelOf("   ")).toBeUndefined(); expect(agentTileLabelOf(undefined)).toBeUndefined(); expect(agentTileLabelOf("Open in ChatGPT")).toBe("Open in ChatGPT");
  });
});
