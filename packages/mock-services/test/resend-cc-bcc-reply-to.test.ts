import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";
import type { StartedMockServices } from "../src/index.js";

describe("resend cc, bcc and reply_to retrieve", () => {
  let started: StartedMockServices;

  beforeAll(async () => {
    started = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await started.stop();
  });

  const sendAndRetrieve = async (payload: Record<string, unknown>) => {
    const sent = await fetch(`${started.baseUrl}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(sent.status).toBe(200);
    const { id } = await sent.json() as { id: string };
    const retrieved = await fetch(`${started.baseUrl}/email/resend/emails/${id}`);
    expect(retrieved.status).toBe(200);
    return await retrieved.json() as Record<string, unknown>;
  };

  it("returns the cc, bcc and reply_to that were sent", async () => {
    const body = await sendAndRetrieve({
      from: "ops@ntwrk.party",
      to: ["venue@example.test"],
      cc: ["copy@example.test"],
      bcc: "blind@example.test",
      reply_to: "replies@example.test",
      subject: "Hello",
      text: "World",
    });
    expect(body.to).toEqual(["venue@example.test"]);
    expect(body.cc).toEqual(["copy@example.test"]);
    expect(body.bcc).toEqual(["blind@example.test"]);
    expect(body.reply_to).toEqual(["replies@example.test"]);
  });

  it("returns empty arrays when none of them were sent", async () => {
    const body = await sendAndRetrieve({
      from: "ops@ntwrk.party",
      to: ["venue@example.test"],
      subject: "Hello",
      text: "World",
    });
    expect(body.cc).toEqual([]);
    expect(body.bcc).toEqual([]);
    expect(body.reply_to).toEqual([]);
  });
});
