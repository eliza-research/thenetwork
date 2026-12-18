import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("email idempotency scope", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("does not replay a send to a different AgentMail inbox under the same key", async () => {
    const body = { to: ["person@example.test"], subject: "Hello", text: "Hi there" };
    const send = (inbox: string) =>
      fetch(`${mock.url}/email/agentmail/v0/inboxes/${inbox}/messages/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "shared-key-1" },
        body: JSON.stringify(body),
      });

    const first = (await (await send("alpha@agentmail.to")).json()) as { message_id: string };
    const secondRes = await send("beta@agentmail.to");
    const second = (await secondRes.json()) as { message_id: string; inbox_id: string };

    expect(secondRes.status).toBe(200);
    expect(second.inbox_id).toBe("beta@agentmail.to");
    expect(second.message_id).not.toBe(first.message_id);

    const betaMessages = (await (
      await fetch(`${mock.url}/email/agentmail/v0/inboxes/beta@agentmail.to/messages`)
    ).json()) as { count: number };
    expect(betaMessages.count).toBe(1);

    const replay = (await (await send("beta@agentmail.to")).json()) as { message_id: string };
    expect(replay.message_id).toBe(second.message_id);
  });
});
