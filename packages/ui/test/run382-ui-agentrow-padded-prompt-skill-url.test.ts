import { describe, expect, test } from "vitest";
import { agentLinksOf } from "../src/components/AgentRow.tsx";

describe("ui-agentrow-padded-prompt-skill-url", () => {
  test("ui-agentrow-padded-prompt-skill-url", () => {
    expect(agentLinksOf({ prompt: "  read this  ", skillUrl: "  https://peon.biz/skill  " })).toEqual({ prompt: "read this", skillUrl: "https://peon.biz/skill" });
    expect(agentLinksOf({ prompt: "read this", skillUrl: "https://peon.biz/skill" })).toEqual({ prompt: "read this", skillUrl: "https://peon.biz/skill" });
  });
});
