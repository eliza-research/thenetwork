import { describe, expect, it } from "vitest";
import { Rng } from "@thenetwork/core";
import { LLMPersonaAgent, personaCard } from "./llmAgent.ts";
import { generatePersonas } from "../generator.ts";
import { Oracle } from "../oracle.ts";
import { newMemory, type PersonaContext } from "./types.ts";
import type { SimMessage } from "../channel.ts";

function makeContext(worldStart: number): { ctx: PersonaContext; msg: SimMessage } {
  const pop = generatePersonas({ n: 6, seed: 7, cities: ["sf"] });
  const persona = pop[0]!;
  const byId = new Map(pop.map(p => [p.id, p]));
  const msg: SimMessage = {
    id: "m-2",
    ts: worldStart + 60_000,
    direction: "outbound",
    channel: "sms",
    from: "network",
    to: persona.id,
    memberId: persona.id,
    body: "Quick question: what kinds of plans sound fun this week?",
    status: "delivered",
    meta: { type: "question" },
  };
  const mem = newMemory();
  mem.joined = true;
  const ctx: PersonaContext = {
    persona,
    now: worldStart + 120_000,
    rng: new Rng(123),
    oracle: new Oracle(pop, 7, worldStart),
    history: [
      {
        id: "m-1",
        ts: worldStart,
        direction: "inbound",
        channel: "sms",
        from: persona.id,
        to: "network",
        memberId: persona.id,
        body: "SECRET_OLD_HISTORY_LINE",
        status: "delivered",
        meta: {},
      },
      msg,
    ],
    memory: mem,
    lookupProposal: () => undefined,
    personaById: id => byId.get(id),
    personasMentioned: () => [],
  };
  return { ctx, msg };
}

describe("LLMPersonaAgent hardening", () => {
  it("sanitizes non-finite metrics in recordResponse without poisoning usageSummary", () => {
    const agent = new LLMPersonaAgent(
      { chat: async () => "{}" },
      Date.UTC(2026, 9, 10, 12),
    );
    agent.recordResponse({
      usage: { promptTokens: 100, completionTokens: 25, reasoningTokens: 5 },
      costMicro: 400,
      latencyMs: 200,
    } as never);
    agent.recordResponse({
      usage: { promptTokens: Number.NaN, completionTokens: -10, reasoningTokens: Number.POSITIVE_INFINITY },
      costMicro: Number.NaN,
      latencyMs: Number.NaN,
    } as never);
    expect(agent.usageSummary()).toEqual({
      calls: 0,
      failures: 0,
      promptTokens: 100,
      completionTokens: 25,
      reasoningTokens: 5,
      costMicro: 400,
      totalLatencyMs: 200,
      meanLatencyMs: 200,
    });
  });

  it("honors maxHistory: 0 and falls back cleanly on non-string JSON text", async () => {
    const worldStart = Date.UTC(2026, 9, 10, 12);
    const { ctx, msg } = makeContext(worldStart);
    const seenPrompts: string[] = [];
    const seenTokens: Array<number | undefined> = [];
    const agent = new LLMPersonaAgent(
      {
        chat: async (messages, opts) => {
          seenPrompts.push(messages.map(m => m.content).join("\n"));
          seenTokens.push(opts?.maxTokens);
          return JSON.stringify({ text: { nested: "not-a-string" } });
        },
      },
      worldStart,
      { maxHistory: 0, maxTokens: Number.NaN, temperature: -1 },
    );

    const reply = await agent.respond(ctx, msg);
    expect(seenPrompts.length).toBeGreaterThan(0);
    expect(seenPrompts[0]).not.toContain("SECRET_OLD_HISTORY_LINE");
    expect(seenPrompts[0]).toContain("Conversation so far:\n(none)");
    expect(seenTokens[0]).toBe(700);
    expect(agent.failures).toBe(1);
    expect(reply.text).not.toContain("[object Object]");
  });

  it("formats personaCard safely with multi-underscore archetypes and non-finite ratios", () => {
    const pop = generatePersonas({ n: 2, seed: 11, cities: ["nyc"] });
    const persona = structuredClone(pop[0]!);
    (persona as { archetype: string }).archetype = "late_night_founder";
    persona.hidden.socialEnergy = Number.NaN;
    persona.hidden.capacity = 2.5;
    const card = personaCard(persona);
    expect(card).toContain("Archetype: late night founder.");
    expect(card).toContain("Social energy 0%");
    expect(card).toContain("spare time this month 100%");
    expect(card).not.toContain("NaN%");
  });
});
