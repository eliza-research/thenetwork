import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { TakeoverAgent } from "../src/takeover.ts";

describe("TakeoverAgent unnamed cancellation", () => {
  test("cancels the earliest upcoming plan, not the first one recorded", async () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const inner = {
      mode: "policy",
      respond: async () => ({ intent: "ack", messageType: "info", decision: "none", delayMs: 0, action: "ignore" }),
      initiative: async () => undefined,
      joinMessage: () => undefined,
    } as never;
    const agent = new TakeoverAgent(inner, now);
    agent.controlled.add("member_1" as never);
    const proposals = {
      later: { decision: "accept", plannedShow: true, enjoyment: 0, others: [], at: now + 5 * DAY },
      sooner: { decision: "accept", plannedShow: true, enjoyment: 0, others: [], at: now + 1 * DAY },
    };
    const ctx = {
      persona: { id: "member_1", archetype: "regular", hidden: { capacity: 0.5 } },
      memory: { proposals, meetings: {}, proactiveReceived: [], questionsAnswered: 0 },
      rng: { bool: () => false },
      now,
    } as never;
    const msg = { id: "msg_1", body: "About the plan", meta: { type: "scheduling" } } as never;
    const pending = agent.respond(ctx, msg);
    const prompt = agent.prompts()[0]!;
    const reply = await agent.answer(prompt.id, { text: "I have to cancel" });
    await pending;
    expect(reply.intent).toBe("flake_notice");
    expect(reply.proposalId).toBe("sooner");
    expect(proposals.sooner.plannedShow).toBe(false);
    expect(proposals.later.plannedShow).toBe(true);
  });
});
