import { describe, expect, test } from "vitest";
import type { AgentReply, PersonaAgent, PersonaContext, SimMessage } from "@thenetwork/sim";
import { TakeoverAgent } from "../src/takeover.ts";

const ack = (): AgentReply => ({
  intent: "ack",
  messageType: "question",
  decision: "none",
  delayMs: 0,
  action: "reply",
  text: "ok",
}) as AgentReply;

function fakeInner(failFor: (memberId: string, attempt: number) => boolean): PersonaAgent {
  const attempts = new Map<string, number>();
  return {
    mode: "policy",
    async respond(ctx) {
      const attempt = (attempts.get(ctx.persona.id) ?? 0) + 1;
      attempts.set(ctx.persona.id, attempt);
      if (failFor(ctx.persona.id, attempt)) throw new Error(`policy failed for ${ctx.persona.id}`);
      return ack();
    },
    async initiative() {
      return undefined;
    },
    async joinMessage() {
      return "";
    },
  };
}

const ctxFor = (memberId: string): PersonaContext =>
  ({ persona: { id: memberId }, now: 1_000 }) as unknown as PersonaContext;
const msgFor = (memberId: string): SimMessage =>
  ({ id: `msg-${memberId}`, body: "Want to meet Sam?", meta: { type: "proposal" } }) as unknown as SimMessage;

describe("TakeoverAgent answer failures", () => {
  test("a failed auto answer keeps the prompt pending so it can be answered again", async () => {
    const agent = new TakeoverAgent(fakeInner((_id, attempt) => attempt === 1), 0);
    agent.controlled.add("m1" as never);
    const replyPromise = agent.respond(ctxFor("m1"), msgFor("m1"));
    const [prompt] = agent.prompts();
    expect(prompt).toBeDefined();

    await expect(agent.answer(prompt!.id, { auto: true })).rejects.toThrow("policy failed for m1");
    expect(agent.waiting).toBe(true);
    expect(agent.prompts().map((p) => p.id)).toEqual([prompt!.id]);

    const reply = await agent.answer(prompt!.id, { auto: true });
    expect(reply.text).toBe("ok");
    await expect(replyPromise).resolves.toMatchObject({ text: "ok" });
    expect(agent.waiting).toBe(false);
  });

  test("releaseAll releases every prompt even when one auto answer fails", async () => {
    const agent = new TakeoverAgent(fakeInner((id) => id === "m1"), 0);
    agent.controlled.add("m1" as never);
    agent.controlled.add("m2" as never);
    const first = agent.respond(ctxFor("m1"), msgFor("m1"));
    const second = agent.respond(ctxFor("m2"), msgFor("m2"));
    expect(agent.prompts()).toHaveLength(2);

    await agent.releaseAll();

    await expect(first).resolves.toMatchObject({ intent: "ignore", action: "ignore" });
    await expect(second).resolves.toMatchObject({ text: "ok" });
    expect(agent.waiting).toBe(false);
    expect(agent.controlled.size).toBe(0);
  });
});
