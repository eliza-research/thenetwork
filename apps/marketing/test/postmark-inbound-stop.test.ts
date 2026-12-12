// spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const env = {
  NODE_ENV: "production",
  MARKETING_ENV: "prod",
  PLATFORM_HASH_KEY: "test-platform-hash-key-32bytes-min",
  MARKETING_API_TOKEN: "tok-admin-1",
  POSTMARK_WEBHOOK_BASIC_USER: "pmuser",
  POSTMARK_WEBHOOK_BASIC_PASS: "pmpass",
};

describe('spec/marketingPolicy.md, "Cross-surface contact safety ... opt-outs" via the Postmark inbound webhook', () => {
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;

  beforeAll(async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 12, 18, 0, 0));
    store = new MemoryMarketingStore({ clock });
    server = await createMarketingServer({ store, clock, port: 0, env });
  });
  afterAll(async () => {
    await server.stop();
  });

  test("the same STOP payload with wrong Basic Auth credentials is rejected and suppresses nobody", async () => {
    const raw = JSON.stringify({
      From: "wrong.creds@example.com",
      To: "outreach@marketing.example",
      TextBody: "STOP",
      MessageID: "pm_inbound_bad_auth",
    });
    const res = await fetch(`${server.url}/api/webhooks/email/postmark`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from("pmuser:not-the-pass").toString("base64")}`,
      },
      body: raw,
    });
    expect(res.status).toBe(401);
    const hash = keyedContactHash("email", "wrong.creds@example.com", env);
    expect(await store.isContactSuppressed(hash!)).toBeNull();
  });

  test("a STOP reply delivered as a Postmark inbound payload suppresses the sender", async () => {
    // Postmark inbound webhook shape: capitalized From/To/TextBody, no RecordType.
    const raw = JSON.stringify({
      FromName: "Lead Person",
      From: "lead.person@example.com",
      FromFull: { Email: "lead.person@example.com", Name: "Lead Person" },
      To: "outreach@marketing.example",
      Subject: "Re: Quick question",
      TextBody: "STOP",
      MessageID: "pm_inbound_1",
    });
    const res = await fetch(`${server.url}/api/webhooks/email/postmark`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from("pmuser:pmpass").toString("base64")}`,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
    const hash = keyedContactHash("email", "lead.person@example.com", env);
    expect(hash).not.toBeNull();
    expect(await store.isContactSuppressed(hash!)).not.toBeNull();
  });

  test("a Postmark inbound reply with STOP in capitalized Subject and empty TextBody suppresses the sender", async () => {
    const raw = JSON.stringify({
      FromName: "Subject Stopper",
      From: "subject.stop@example.com",
      FromFull: { Email: "subject.stop@example.com", Name: "Subject Stopper" },
      To: "outreach@marketing.example",
      Subject: "STOP",
      TextBody: "",
      MessageID: "pm_inbound_subject_stop_1",
    });
    const res = await fetch(`${server.url}/api/webhooks/email/postmark`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from("pmuser:pmpass").toString("base64")}`,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
    const hash = keyedContactHash("email", "subject.stop@example.com", env);
    expect(hash).not.toBeNull();
    expect(await store.isContactSuppressed(hash!)).not.toBeNull();
  });
});
