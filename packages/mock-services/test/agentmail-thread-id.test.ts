import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("agentmail thread ids agree across send, messages and threads", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 18, 15, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
  });

  async function sendRoot(subject: string) {
    const res = await fetch(
      `${mock.url}/email/agentmail/v0/inboxes/ops/messages/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: ["someone@example.com"],
          subject,
          text: "hello",
        }),
      },
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  async function sendReply(messageId: string) {
    const res = await fetch(
      `${mock.url}/email/agentmail/v0/inboxes/ops/messages/${messageId}/reply`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: ["someone@example.com"],
          subject: "Re: hello",
          text: "reply",
        }),
      },
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  async function listMessages() {
    const res = await fetch(
      `${mock.url}/email/agentmail/v0/inboxes/ops/messages`,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      messages: Record<string, unknown>[];
    };
    return json.messages;
  }

  async function listThreads() {
    const res = await fetch(
      `${mock.url}/email/agentmail/v0/inboxes/ops/threads`,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      threads: Record<string, unknown>[];
    };
    return json.threads;
  }

  it("lists the sent message under the thread id send answered", async () => {
    const sent = await sendRoot("hello");
    const messages = await listMessages();
    const listed = messages.find((m) => m.message_id === sent.message_id);
    expect(listed?.thread_id).toBe(sent.thread_id);
    const threads = await listThreads();
    expect(threads).toHaveLength(1);
    expect(threads[0]?.thread_id).toBe(sent.thread_id);
    expect(threads[0]?.message_count).toBe(1);
  });

  it("keeps a reply in its parent thread on every endpoint", async () => {
    const sent = await sendRoot("hello");
    const reply = await sendReply(String(sent.message_id));
    expect(reply.thread_id).toBe(sent.thread_id);
    const messages = await listMessages();
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message.thread_id).toBe(sent.thread_id);
    }
    const threads = await listThreads();
    expect(threads).toHaveLength(1);
    expect(threads[0]?.thread_id).toBe(sent.thread_id);
    expect(threads[0]?.message_count).toBe(2);
  });

  it("gives a second root message its own thread", async () => {
    const first = await sendRoot("first");
    const second = await sendRoot("second");
    expect(second.thread_id).not.toBe(first.thread_id);
    const threads = await listThreads();
    expect(threads).toHaveLength(2);
    expect(threads.map((t) => t.thread_id).sort()).toEqual(
      [first.thread_id, second.thread_id].sort(),
    );
  });

  it("preserves the immediate parent and one thread through nested replies", async () => {
    const sent = await sendRoot("hello");
    const reply = await sendReply(String(sent.message_id));
    const nested = await sendReply(String(reply.message_id));
    const messages = await listMessages();
    expect(messages.find(m => m.message_id === nested.message_id)).toMatchObject({
      thread_id: sent.thread_id, in_reply_to: reply.message_id,
    });
    expect(await listThreads()).toMatchObject([{ thread_id: sent.thread_id, message_count: 3 }]);
  });

  it("refuses missing parents and parents from a different inbox or provider", async () => {
    const sent = await sendRoot("hello");
    const resend = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "ops@agentmail.to", to: ["someone@example.com"], subject: "hello", text: "message" }),
    });
    expect(resend.status).toBe(200);
    const { id } = await resend.json() as { id: string };
    for (const [inbox, parent] of [["ops", "unknown"], ["ops", id], ["ops@other.example", sent.message_id]]) {
      const result = await fetch(`${mock.url}/email/agentmail/v0/inboxes/${inbox}/messages/${parent}/reply`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: ["someone@example.com"], text: "reply" }),
      });
      expect(result.status).toBe(404);
    }
    expect(await listMessages()).toHaveLength(1);
  });
});
