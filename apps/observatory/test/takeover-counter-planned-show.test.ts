import { describe, expect, test } from "vitest";
import { newMemory, Rng, type AgentReply, type PersonaAgent, type PersonaContext, type SimMessage } from "@thenetwork/sim";
import { TakeoverAgent } from "../src/takeover.ts";

const inner: PersonaAgent = {
  mode: "policy",
  async respond(): Promise<AgentReply> {
    throw new Error("the player's own words never reach the inner agent");
  },
  async initiative() {
    return undefined;
  },
  async joinMessage() {
    return "";
  },
};

function ctxFor(): PersonaContext {
  return {
    persona: {
      id: "m1",
      archetype: "regular",
      homeCity: "nyc",
      routine: { wake: 7, sleep: 23, busyBlocks: [] },
      hidden: {
        capacity: 0.9,
        trips: [],
        workIntensity: 0,
        responsiveness: { ignoreProb: 0, latencyMedianMin: 5, latencySigma: 0.1 },
      },
    },
    memory: newMemory(),
    // Noon in New York: inside the persona's waking hours.
    now: Date.UTC(2026, 0, 5, 17, 0),
    rng: new Rng("takeover-counter"),
    oracle: {
      options: { stableDecisions: false },
      evaluate: () => ({
        participants: { m1: { wouldAccept: true, wouldShow: false, enjoyment: 0.8, acceptProb: 0.9 } },
        flags: [],
      }),
    },
    history: [],
    lookupProposal: () => undefined,
    personaById: () => undefined,
    personasMentioned: () => [],
  } as unknown as PersonaContext;
}

const msg = {
  id: "msg-1",
  body: "Want to meet Sam on Thursday?",
  meta: { type: "proposal", proposalId: "p1", participants: ["m1", "m2"] },
} as unknown as SimMessage;

async function answerAsPlayer(text: string, prior?: { decision: string; plannedShow: boolean }) {
  const ctx = ctxFor();
  if (prior) ctx.memory.proposals["p1"] = { ...prior, enjoyment: 0, others: ["m2"] } as never;
  const agent = new TakeoverAgent(inner, 0);
  agent.controlled.add("m1" as never);
  const replyPromise = agent.respond(ctx, msg);
  const [prompt] = agent.prompts();
  const reply = await agent.answer(prompt!.id, { text });
  await replyPromise;
  return { reply, plan: ctx.memory.proposals["p1"] };
}

describe("TakeoverAgent player decisions", () => {
  test("a counter asks for another day and does not commit the persona to show", async () => {
    const { reply, plan } = await answerAsPlayer("How about another day?");
    expect(reply).toMatchObject({ intent: "counter", decision: "counter", proposalId: "p1" });
    expect(plan).toMatchObject({ decision: "counter", plannedShow: false });
  });

  test("a yes still commits the persona to show", async () => {
    const { reply, plan } = await answerAsPlayer("Yes, sounds good");
    expect(reply).toMatchObject({ intent: "accept", decision: "accept", proposalId: "p1" });
    expect(plan).toMatchObject({ decision: "accept", plannedShow: true });
  });

  test("a no declines and does not commit the persona to show", async () => {
    const { reply, plan } = await answerAsPlayer("No, I can't make it");
    expect(reply).toMatchObject({ intent: "decline", decision: "decline", proposalId: "p1" });
    expect(plan).toMatchObject({ decision: "decline", plannedShow: false });
  });

  test("re-answering flips plannedShow with the new decision", async () => {
    const countered = await answerAsPlayer("How about another day?", { decision: "accept", plannedShow: true });
    expect(countered.plan).toMatchObject({ decision: "counter", plannedShow: false });
    const accepted = await answerAsPlayer("Yes, sounds good", { decision: "counter", plannedShow: false });
    expect(accepted.plan).toMatchObject({ decision: "accept", plannedShow: true });
  });
});
