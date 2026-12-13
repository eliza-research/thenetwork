import { describe, expect, test } from "vitest";
import { CANONICAL_MARKETING_AGENTS, PERSONA_SOCIAL_PLAYBOOKS, SOCIAL_CHANNEL_GUIDANCE } from "../src/constants.ts";

describe("marketing agents and playbooks", () => {
  test("the tables cannot be mutated through their exports", () => {
    expect(Object.isFrozen(CANONICAL_MARKETING_AGENTS)).toBe(true);
    expect(Object.isFrozen(CANONICAL_MARKETING_AGENTS[0])).toBe(true);
    expect(Object.isFrozen(SOCIAL_CHANNEL_GUIDANCE)).toBe(true);
    expect(Object.isFrozen(SOCIAL_CHANNEL_GUIDANCE.x)).toBe(true);
    expect(Object.isFrozen(PERSONA_SOCIAL_PLAYBOOKS)).toBe(true);
    const playbook = Object.values(PERSONA_SOCIAL_PLAYBOOKS)[0]!;
    expect(Object.isFrozen(playbook)).toBe(true);
    expect(Object.isFrozen(playbook.objectionHandlers)).toBe(true);
    expect(Object.isFrozen(playbook.forbiddenTopics)).toBe(true);
    expect(() => {
      (SOCIAL_CHANNEL_GUIDANCE.x as { maxColdTouchesPerContact: number }).maxColdTouchesPerContact = 99;
    }).toThrow();
    expect(SOCIAL_CHANNEL_GUIDANCE.x.maxColdTouchesPerContact).toBe(1);
  });
});
