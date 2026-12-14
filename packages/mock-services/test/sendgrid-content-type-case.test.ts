import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("sendgrid content type case", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const send = async (content: Array<{ type: string; value: string }>) => {
    const res = await fetch(`${mock.url}/email/sendgrid/v3/mail/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: "person@example.test" }] }],
        from: { email: "ops@example.test" },
        subject: "Hello",
        content,
      }),
    });
    expect(res.status).toBe(202);
    const state = (await (await fetch(`${mock.url}/_mock/state/email`)).json()) as {
      messages: Array<{ text: string; html?: string }>;
    };
    return state.messages[state.messages.length - 1]!;
  };

  it("a capitalised content type still names its part", async () => {
    const msg = await send([
      { type: "TEXT/HTML", value: "<p>Hi</p>" },
      { type: "Text/Plain; charset=utf-8", value: "Hi" },
    ]);
    expect(msg.text).toBe("Hi");
    expect(msg.html).toBe("<p>Hi</p>");
  });

  it("the canonical types keep their reading", async () => {
    const msg = await send([
      { type: "text/plain", value: "Plain" },
      { type: "text/html", value: "<p>Plain</p>" },
    ]);
    expect(msg.text).toBe("Plain");
    expect(msg.html).toBe("<p>Plain</p>");
  });
});
