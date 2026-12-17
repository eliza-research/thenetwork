import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type BatchResult = { To: string; SubmittedAt: string; MessageID: string; ErrorCode: number; Message: string };

describe("Postmark batch emails", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function sendBatch(mock: MockServicesServer, payload: unknown) {
    return fetch(`${mock.url}/email/postmark/email/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-postmark-server-token": "pm_test_token",
      },
      body: JSON.stringify(payload),
    });
  }

  async function emailSubjects(mock: MockServicesServer) {
    const state = (await (await fetch(`${mock.url}/_mock/state/email`)).json()) as {
      messages: Array<{ subject: string; provider: string }>;
    };
    return state.messages.filter((m) => m.provider === "postmark").map((m) => m.subject);
  }

  it("returns one ordered result per message and keeps valid sends when one entry fails", async () => {
    const mock = await startMockServices({ seed: 71 });
    servers.push(mock);

    const res = await sendBatch(mock, [
      { From: "ops@ntwrk.party", To: "first@example.test", Subject: "First", TextBody: "one" },
      { From: "ops@ntwrk.party", Subject: "No recipient", TextBody: "bad" },
      { From: "ops@ntwrk.party", To: "third@example.test", Subject: "Third", TextBody: "three" },
    ]);
    expect(res.status).toBe(200);
    const results = (await res.json()) as BatchResult[];
    expect(results).toHaveLength(3);
    expect(results[0]!.ErrorCode).toBe(0);
    expect(results[0]!.To).toBe("first@example.test");
    expect(results[0]!.MessageID).toBeTruthy();
    expect(results[1]!.ErrorCode).toBe(300);
    expect(results[1]!.MessageID).toBe("");
    expect(results[2]!.ErrorCode).toBe(0);
    expect(results[2]!.To).toBe("third@example.test");
    expect(results[2]!.MessageID).not.toBe(results[0]!.MessageID);
    expect(await emailSubjects(mock)).toEqual(["First", "Third"]);
  });

  it("rejects a non-array payload and a batch over 500 without sending", async () => {
    const mock = await startMockServices({ seed: 72 });
    servers.push(mock);

    const notArray = await sendBatch(mock, {
      From: "ops@ntwrk.party",
      To: "one@example.test",
      Subject: "Single",
      TextBody: "hi",
    });
    expect(notArray.status).toBe(422);
    expect(((await notArray.json()) as { ErrorCode: number }).ErrorCode).toBe(300);
    expect(await emailSubjects(mock)).toEqual([]);

    const tooMany = await sendBatch(
      mock,
      Array.from({ length: 501 }, (_, i) => ({
        From: "ops@ntwrk.party",
        To: `user${i}@example.test`,
        Subject: "Bulk",
        TextBody: "hi",
      })),
    );
    expect(tooMany.status).toBe(422);
    expect(((await tooMany.json()) as { ErrorCode: number }).ErrorCode).toBe(300);
    expect(await emailSubjects(mock)).toEqual([]);
  });
});
