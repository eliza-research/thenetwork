import { afterEach, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";
import type { StartedMockServices } from "../src/index.js";

const MESSAGING_SERVICE_SID = "MG0123456789abcdef0123456789abcdef";

describe("twilio MessagingServiceSid send", () => {
  let started: StartedMockServices | undefined;

  afterEach(async () => {
    await started?.stop();
    started = undefined;
  });

  const sendSms = async (form: Record<string, string>) => {
    started = await startMockServices({ port: 0, seed: 43 });
    const response = await fetch(
      `${started.baseUrl}/twilio/2010-04-01/Accounts/ACmock/Messages.json`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
      },
    );
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  it("accepts MessagingServiceSid without From and records messaging_service_sid", async () => {
    const { status, body } = await sendSms({
      To: "+12125550123",
      MessagingServiceSid: MESSAGING_SERVICE_SID,
      Body: "hello from a messaging service",
    });
    expect(status).toBe(201);
    expect(body.status).toBe("queued");
    expect(body.messaging_service_sid).toBe(MESSAGING_SERVICE_SID);
  });

  it("accepts From together with MessagingServiceSid and records both", async () => {
    const { status, body } = await sendSms({
      To: "+12125550123",
      From: "+14155550100",
      MessagingServiceSid: MESSAGING_SERVICE_SID,
      Body: "hello with both senders",
    });
    expect(status).toBe(201);
    expect(body.from).toBe("+14155550100");
    expect(body.messaging_service_sid).toBe(MESSAGING_SERVICE_SID);
  });

  it("still rejects a send with neither From nor MessagingServiceSid", async () => {
    const { status, body } = await sendSms({
      To: "+12125550123",
      Body: "no sender at all",
    });
    expect(status).toBe(400);
    expect(body.code).toBe(21211);
  });
});
