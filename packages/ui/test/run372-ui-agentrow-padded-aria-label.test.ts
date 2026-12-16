import { describe, expect, test } from "vitest";
import { agentRowLabelOf } from "../src/components/AgentRow.tsx";

describe("ui-agentrow-padded-aria-label", () => {
  test("ui-agentrow-padded-aria-label", () => {
    expect(agentRowLabelOf("  Open your agent  ")).toBe("Open your agent");
    expect(agentRowLabelOf("Open your agent")).toBe("Open your agent"); expect(agentRowLabelOf("   ")).toBe("Open your agent"); expect(agentRowLabelOf(undefined)).toBe("Open your agent");
  });
});
