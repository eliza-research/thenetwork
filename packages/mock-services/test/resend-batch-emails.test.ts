import { describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.ts";

async function sendBatch(
  baseUrl: string,
  entries: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: { data?: { id: string }[] } }> {
  const res = await fetch(`${baseUrl}/email/resend/emails/batch`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(entries),
  });
  return { status: res.status, body: (await res.json()) as { data?: { id: string }[] } };
}

async function emailCount(baseUrl: string): Promise<number> {
  const res = await fetch(`${baseUrl}/_mock/state/email`);
  const body = (await res.json()) as { messages: unknown[] };
  return body.messages.length;
}

describe("resend batch emails", () => {
  it("sends a batch of two and returns ids in payload order", async () => {
    const mock = await startMockServices({ port: 0, seed: 61 });
    try {
      const { status, body } = await sendBatch(mock.url, [
        { from: "ops@ntwrk.party", to: "ada@example.com", subject: "First", text: "one" },
        { from: "ops@ntwrk.party", to: ["grace@example.com"], subject: "Second", text: "two" },
      ]);
      expect(status).toBe(200);
      expect(body.data).toHaveLength(2);
      const [first, second] = body.data!;
      expect(first!.id).not.toBe(second!.id);
      const firstRes = await fetch(`${mock.url}/email/resend/emails/${first!.id}`);
      const firstBody = (await firstRes.json()) as { subject: string; to: string[] };
      expect(firstBody.subject).toBe("First");
      expect(firstBody.to).toEqual(["ada@example.com"]);
      const secondRes = await fetch(`${mock.url}/email/resend/emails/${second!.id}`);
      const secondBody = (await secondRes.json()) as { subject: string; to: string[] };
      expect(secondBody.subject).toBe("Second");
      expect(secondBody.to).toEqual(["grace@example.com"]);
      expect(await emailCount(mock.url)).toBe(2);
    } finally {
      await mock.stop(true);
    }
  });

  it("rejects the whole batch when an entry has no recipient or there are over 100", async () => {
    const mock = await startMockServices({ port: 0, seed: 62 });
    try {
      const missing = await sendBatch(mock.url, [
        { from: "ops@ntwrk.party", to: "ada@example.com", subject: "First", text: "one" },
        { from: "ops@ntwrk.party", subject: "Second", text: "two" },
      ]);
      expect(missing.status).toBe(422);
      expect(await emailCount(mock.url)).toBe(0);
      const tooMany = await sendBatch(
        mock.url,
        Array.from({ length: 101 }, (_, i) => ({
          from: "ops@ntwrk.party",
          to: "ada@example.com",
          subject: `Bulk ${i}`,
          text: "bulk",
        })),
      );
      expect(tooMany.status).toBe(422);
      expect(await emailCount(mock.url)).toBe(0);
    } finally {
      await mock.stop(true);
    }
  });

  it("replays a batch under one idempotency key without resending", async () => {
    const mock = await startMockServices({ port: 0, seed: 63 });
    try {
      const entries = [
        { from: "ops@ntwrk.party", to: "ada@example.com", subject: "First", text: "one" },
        { from: "ops@ntwrk.party", to: "grace@example.com", subject: "Second", text: "two" },
      ];
      const first = await sendBatch(mock.url, entries, { "idempotency-key": "batch-key-1" });
      expect(first.status).toBe(200);
      const replay = await sendBatch(mock.url, entries, { "idempotency-key": "batch-key-1" });
      expect(replay.status).toBe(200);
      expect(replay.body.data).toEqual(first.body.data);
      expect(await emailCount(mock.url)).toBe(2);
    } finally {
      await mock.stop(true);
    }
  });
});

describe("resend batch review regressions", () => {
  it("rejects non-string recipients and cc/bcc without sending", async () => {
    const mock = await startMockServices({ port: 0, seed: 64 });
    try {
      for (const entry of [
        { from: "ops@ntwrk.party", to: [123], subject: "Bad", text: "x" },
        { from: "ops@ntwrk.party", to: 123, subject: "Bad", text: "x" },
        { from: "ops@ntwrk.party", to: [null], subject: "Bad", text: "x" },
        {
          from: "ops@ntwrk.party",
          to: ["ada@example.com"],
          cc: ["grace@example.com"],
          subject: "Bad",
          text: "x",
        },
      ]) {
        const res = await sendBatch(mock.url, [entry]);
        expect(res.status).toBe(422);
        expect((res.body as unknown as { name: string }).name).toBe("validation_error");
      }
      expect(await emailCount(mock.url)).toBe(0);
    } finally {
      await mock.stop(true);
    }
  });

  it("does not duplicate a concurrent batch and rejects a different body for the key", async () => {
    const mock = await startMockServices({ port: 0, seed: 65 });
    try {
      const entries = [
        { from: "ops@ntwrk.party", to: "ada@example.com", subject: "First", text: "one" },
        { from: "ops@ntwrk.party", to: "grace@example.com", subject: "Second", text: "two" },
      ];
      const results = await Promise.all([
        sendBatch(mock.url, entries, { "idempotency-key": "batch-race-key" }),
        sendBatch(mock.url, entries, { "idempotency-key": "batch-race-key" }),
      ]);
      const statuses = results.map((res) => res.status).sort((a, b) => a - b);
      expect(statuses[0]).toBe(200);
      expect([200, 409]).toContain(statuses[1]);
      const conflict = results.find((res) => res.status === 409);
      if (conflict) {
        expect((conflict.body as unknown as { name: string }).name).toBe("concurrent_request");
      }
      expect(await emailCount(mock.url)).toBe(2);
      const different = await sendBatch(
        mock.url,
        [{ from: "ops@ntwrk.party", to: "ada@example.com", subject: "Other", text: "x" }],
        { "idempotency-key": "batch-race-key" },
      );
      expect(different.status).toBe(422);
      expect((different.body as unknown as { name: string }).name).toBe(
        "invalid_idempotency_key",
      );
      expect(await emailCount(mock.url)).toBe(2);
    } finally {
      await mock.stop(true);
    }
  });
});
