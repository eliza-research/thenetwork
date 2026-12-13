import { describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

async function setup() {
  const mock = await startMockServices({ port: 0, seed: 1 });
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const get = async (path: string) => {
    const res = await fetch(`${mock.url}${path}`);
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  return { mock, post, get };
}

const cc = ["cc@example.com"];
const bcc = ["bcc@example.com"];
const replyTo = ["reply@example.com"];

describe("mock email cc/bcc/reply-to", () => {
  test("resend keeps cc, bcc and reply_to on readback", async () => {
    const { mock, post, get } = await setup();
    try {
      const sent = await post("/email/resend/emails", {
        from: "sender@example.com",
        to: ["to@example.com"],
        cc,
        bcc,
        reply_to: replyTo,
        subject: "resend cc",
        text: "hi",
      });
      expect(sent.status).toBe(200);
      const read = await get(`/email/resend/emails/${sent.json.id as string}`);
      expect(read.json.cc).toEqual(cc);
      expect(read.json.bcc).toEqual(bcc);
      expect(read.json.reply_to).toEqual(replyTo);
    } finally {
      await mock.stop(true);
    }
  });

  test("sendgrid keeps personalization cc/bcc and reply_to", async () => {
    const { mock, post, get } = await setup();
    try {
      const sent = await post("/email/sendgrid/v3/mail/send", {
        personalizations: [{
          to: [{ email: "to@example.com" }],
          cc: [{ email: "cc@example.com" }],
          bcc: [{ email: "bcc@example.com" }],
        }],
        from: { email: "sender@example.com" },
        reply_to: { email: "reply@example.com" },
        subject: "sendgrid cc",
        content: [{ type: "text/plain", value: "hi" }],
      });
      expect(sent.status).toBe(202);
      const list = await get("/email/smtp/messages");
      const messages = list.json.messages as Array<Record<string, unknown>>;
      const msg = messages.find((m) => m.subject === "sendgrid cc");
      expect(msg?.cc).toEqual(cc);
      expect(msg?.bcc).toEqual(bcc);
      expect(msg?.replyTo).toEqual(replyTo);
    } finally {
      await mock.stop(true);
    }
  });

  test("postmark keeps Cc, Bcc and ReplyTo", async () => {
    const { mock, post, get } = await setup();
    try {
      const sent = await post("/email/postmark/email", {
        From: "sender@example.com",
        To: "to@example.com",
        Cc: "cc@example.com",
        Bcc: "bcc@example.com",
        ReplyTo: "reply@example.com",
        Subject: "postmark cc",
        TextBody: "hi",
      });
      expect(sent.status).toBe(200);
      const list = await get("/email/smtp/messages");
      const messages = list.json.messages as Array<Record<string, unknown>>;
      const msg = messages.find((m) => m.subject === "postmark cc");
      expect(msg?.cc).toEqual(cc);
      expect(msg?.bcc).toEqual(bcc);
      expect(msg?.replyTo).toEqual(replyTo);
    } finally {
      await mock.stop(true);
    }
  });

  test("agentmail keeps cc, bcc and reply_to on readback", async () => {
    const { mock, post, get } = await setup();
    try {
      const sent = await post("/email/agentmail/v0/inboxes/inbox-1/messages/send", {
        to: ["to@example.com"],
        cc,
        bcc,
        reply_to: replyTo,
        subject: "agentmail cc",
        text: "hi",
      });
      expect(sent.status).toBe(200);
      const list = await get("/email/agentmail/v0/inboxes/inbox-1/messages");
      const messages = list.json.messages as Array<Record<string, unknown>>;
      const msg = messages.find((m) => m.subject === "agentmail cc");
      expect(msg?.cc).toEqual(cc);
      expect(msg?.bcc).toEqual(bcc);
      expect(msg?.reply_to).toEqual(replyTo);
    } finally {
      await mock.stop(true);
    }
  });
});
