import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("work-comms idempotency conflict", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const post = async (path: string, key: string, body: Record<string, unknown>) => {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  it("rejects a reused work-email key with a different payload instead of dropping the new email", async () => {
    const first = await post("/work-comms/work-email/send", "intro-1", {
      to: ["candidate@example.test"],
      subject: "Intro",
      text: "hello",
    });
    expect(first.status).toBe(200);

    const replay = await post("/work-comms/work-email/send", "intro-1", {
      to: ["candidate@example.test"],
      subject: "Intro",
      text: "hello",
    });
    expect(replay.status).toBe(200);
    expect(replay.json.id).toBe(first.json.id);

    const conflict = await post("/work-comms/work-email/send", "intro-1", {
      to: ["other@example.test"],
      subject: "Corrected intro",
      text: "hello again",
    });
    expect(conflict.status).toBe(409);

    const sent = (await (await fetch(`${mock.url}/work-comms/work-email/sent`)).json()) as {
      emails: Array<Record<string, unknown>>;
    };
    expect(sent.emails).toHaveLength(1);
    expect(sent.emails[0]?.to).toEqual(["candidate@example.test"]);

    const fresh = await post("/work-comms/work-email/send", "intro-2", {
      to: ["other@example.test"],
      subject: "Corrected intro",
      text: "hello again",
    });
    expect(fresh.status).toBe(200);
    expect(fresh.json.id).not.toBe(first.json.id);
  });

  it("rejects a reused work-email key with a different bounceReason instead of replaying the first bounce", async () => {
    const first = await post("/work-comms/work-email/send", "bounce-1", {
      to: ["bounce-candidate@example.test"],
      subject: "Intro",
      text: "hello",
      simulateBounce: true,
      bounceReason: "mailbox_full",
    });
    expect(first.status).toBe(200);

    const replay = await post("/work-comms/work-email/send", "bounce-1", {
      to: ["bounce-candidate@example.test"],
      subject: "Intro",
      text: "hello",
      simulateBounce: true,
      bounceReason: "mailbox_full",
    });
    expect(replay.status).toBe(200);
    expect(replay.json.id).toBe(first.json.id);

    const conflict = await post("/work-comms/work-email/send", "bounce-1", {
      to: ["bounce-candidate@example.test"],
      subject: "Intro",
      text: "hello",
      simulateBounce: true,
      bounceReason: "user_unknown",
    });
    expect(conflict.status).toBe(409);
  });

  it("rejects a reused meeting key with a different payload instead of returning the old meeting", async () => {
    const first = await post("/work-comms/meetings", "meet-1", {
      title: "Intro call",
      startAtMs: 1_800_000_000_000,
      participants: ["candidate", "manager"],
    });
    expect(first.status).toBe(201);

    const replay = await post("/work-comms/meetings", "meet-1", {
      title: "Intro call",
      startAtMs: 1_800_000_000_000,
      participants: ["candidate", "manager"],
    });
    expect(replay.status).toBe(200);
    expect(replay.json.id).toBe(first.json.id);

    const conflict = await post("/work-comms/meetings", "meet-1", {
      title: "Rescheduled intro call",
      startAtMs: 1_800_086_400_000,
      participants: ["candidate", "manager"],
    });
    expect(conflict.status).toBe(409);

    const meetings = (await (await fetch(`${mock.url}/work-comms/meetings`)).json()) as {
      meetings: Array<Record<string, unknown>>;
    };
    expect(meetings.meetings).toHaveLength(1);
    expect(meetings.meetings[0]?.title).toBe("Intro call");
  });
});
