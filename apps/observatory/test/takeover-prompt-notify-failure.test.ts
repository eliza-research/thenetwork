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

const inner: PersonaAgent = {
  mode: "policy",
  async respond() {
    return ack();
  },
  async initiative() {
    return undefined;
  },
  async joinMessage() {
    return "";
  },
};

const ctx = { persona: { id: "m1" }, now: 1_000 } as unknown as PersonaContext;
const msg = { id: "msg-m1", body: "Want to meet Sam?", meta: { type: "proposal" } } as unknown as SimMessage;

describe("TakeoverAgent prompt notification failures", () => {
  test("a throwing onPrompt does not leave the prompt pending", async () => {
    let notifications = 0;
    const agent = new TakeoverAgent(inner, 0, () => {
      notifications += 1;
      if (notifications === 1) throw new Error("push failed");
    });
    agent.controlled.add("m1" as never);

    await expect(agent.respond(ctx, msg)).rejects.toThrow("push failed");
    expect(agent.waiting).toBe(false);
    expect(agent.prompts()).toEqual([]);

    const replyPromise = agent.respond(ctx, msg);
    const [prompt] = agent.prompts();
    expect(prompt).toBeDefined();
    const reply = await agent.answer(prompt!.id, { auto: true });
    expect(reply.text).toBe("ok");
    await expect(replyPromise).resolves.toMatchObject({ text: "ok" });
    expect(agent.waiting).toBe(false);
  });
});
