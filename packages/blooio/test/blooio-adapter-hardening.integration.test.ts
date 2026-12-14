import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";
import { BlooioApiError, BlooioClient } from "../src/blooio/client.ts";
import { OutboundQueue, recipientWindowHasher } from "../src/outbound-queue.ts";
import { ChannelSendError } from "../src/types.ts";

const LINE = "+12125550100";
const NY = "America/New_York";

let url = "";
let sql: SQL | undefined;

describe.skipIf(!pgAvailable)("BlooioAdapter receipt reconciliation with OutboundQueue on PostgreSQL 16", () => {
  beforeAll(async () => {
    url = await migratedDb("blooio_adapter_hardening");
    sql = new SQL({ url, max: 2 });
  }, 60_000);

  afterAll(async () => {
    await sql?.close().catch(() => {});
    if (url) await dropDb(url);
  });

  test("a 404 status lookup for a key already admitted during send stays unknown_acceptance instead of triggering a resend", async () => {
    const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
    let postCalls = 0;
    let statusCalls = 0;

    const client = new BlooioClient({
      apiKey: "synthetic-blooio-key",
      clock,
      fetch: async (input, init) => {
        if (init?.method === "POST") {
          postCalls += 1;
          return Response.json(
            { data: { id: "msg_admitted_1", status: "queued", protocol: "imessage" } },
            { status: 201 },
          );
        }
        if (input.includes("/messages/msg_admitted_1/status")) {
          statusCalls += 1;
          return Response.json(
            { error: { code: "not_found", message: "status replica lag" } },
            { status: 404 },
          );
        }
        throw new Error(`unexpected request: ${input}`);
      },
    });
    const adapter = new BlooioAdapter(client, LINE);
    const q = new OutboundQueue({
      sql: sql!,
      clock,
      provider: adapter,
      line: LINE,
      app: "friendship",
      checks: { live: () => true },
      newChatsPerLinePerDay: 1000,
      perLinePerDay: 1000,
      recipientWindowKey: recipientWindowHasher("synthetic-window-key"),
    });

    await q.enqueue(sql!, [
      {
        id: "admitted-lag-1",
        to: "+12125550101",
        kind: "transactional",
        text: "Your table is confirmed.",
        timeZone: NY,
      },
    ]);
    await q.drain();
    expect(postCalls).toBe(1);

    await sql!`
      update platform.outbound
      set status = 'unknown_acceptance', provider_message_id = null, sent_at = null, ended_at = null,
          to_address = '+12125550101', body = 'Your table is confirmed.', in_doubt = true
      where id = 'admitted-lag-1'
    `;

    await q.drain();
    expect(statusCalls).toBe(1);

    const [afterLag] = await sql!<{ status: string; note: string | null }[]>`
      select status, note from platform.outbound where id = 'admitted-lag-1'
    `;
    expect(afterLag?.status).toBe("unknown_acceptance");
    expect(afterLag?.note).not.toBe("receipt lookup: never admitted");

    await q.drain();
    expect(postCalls).toBe(1);
  });

  test("OutboundQueue rejects mismatched message ids in status responses without corrupting platform.outbound.provider_message_id", async () => {
    const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
    let statusAttempt = 0;

    const client = new BlooioClient({
      apiKey: "synthetic-blooio-key",
      clock,
      fetch: async (input, init) => {
        if (init?.method === "POST") {
          return Response.json(
            { data: { id: "msg_expected_2", status: "queued", protocol: "imessage" } },
            { status: 201 },
          );
        }
        if (input.includes("/messages/msg_expected_2/status")) {
          statusAttempt += 1;
          if (statusAttempt === 1) {
            return Response.json(
              { data: { id: "msg_other_999", status: "delivered", protocol: "imessage" } },
              { status: 200 },
            );
          }
          return Response.json(
            { data: { id: "  msg_expected_2  ", chat_id: "   ", status: "delivered", protocol: "imessage" } },
            { status: 200 },
          );
        }
        throw new Error(`unexpected request: ${input}`);
      },
    });
    const adapter = new BlooioAdapter(client, LINE);
    const q = new OutboundQueue({
      sql: sql!,
      clock,
      provider: adapter,
      line: LINE,
      app: "friendship",
      checks: { live: () => true },
      newChatsPerLinePerDay: 1000,
      perLinePerDay: 1000,
      recipientWindowKey: recipientWindowHasher("synthetic-window-key"),
    });

    await q.enqueue(sql!, [
      {
        id: "mismatch-id-2",
        to: "+12125550102",
        kind: "transactional",
        text: "Meetup starts at 7pm.",
        timeZone: NY,
      },
    ]);
    await q.drain();

    await sql!`
      update platform.outbound
      set status = 'unknown_acceptance', provider_message_id = null, sent_at = null, ended_at = null,
          to_address = '+12125550102', body = 'Meetup starts at 7pm.', in_doubt = true
      where id = 'mismatch-id-2'
    `;

    await q.drain();
    const [afterMismatch] = await sql!<{ status: string; provider_message_id: string | null }[]>`
      select status, provider_message_id from platform.outbound where id = 'mismatch-id-2'
    `;
    expect(afterMismatch).toEqual({ status: "unknown_acceptance", provider_message_id: null });

    await q.drain();
    const [afterValid] = await sql!<{ status: string; provider_message_id: string | null }[]>`
      select status, provider_message_id from platform.outbound where id = 'mismatch-id-2'
    `;
    expect(afterValid).toEqual({ status: "delivered", provider_message_id: "msg_expected_2" });
  });

  test("OutboundQueue rejects mismatched chat ids in status responses without corrupting platform.outbound.chat_id", async () => {
    const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
    let statusAttempt = 0;

    const client = new BlooioClient({
      apiKey: "synthetic-blooio-key",
      clock,
      fetch: async (input, init) => {
        if (init?.method === "POST") {
          return Response.json(
            { data: { id: "msg_expected_3", chat_id: "chat_expected_3", status: "queued", protocol: "imessage" } },
            { status: 201 },
          );
        }
        if (input.includes("/chats/chat_expected_3/messages/msg_expected_3/status")) {
          statusAttempt += 1;
          if (statusAttempt === 1) {
            return Response.json(
              { data: { id: "msg_expected_3", chat_id: "chat_other_999", status: "delivered", protocol: "imessage" } },
              { status: 200 },
            );
          }
          return Response.json(
            { data: { id: "msg_expected_3", chat_id: "  chat_expected_3  ", status: "delivered", protocol: "imessage" } },
            { status: 200 },
          );
        }
        throw new Error(`unexpected request: ${input}`);
      },
    });
    const adapter = new BlooioAdapter(client, LINE);
    const q = new OutboundQueue({
      sql: sql!,
      clock,
      provider: adapter,
      line: LINE,
      app: "friendship",
      checks: { live: () => true },
      newChatsPerLinePerDay: 1000,
      perLinePerDay: 1000,
      recipientWindowKey: recipientWindowHasher("synthetic-window-key"),
    });

    await q.enqueue(sql!, [
      {
        id: "mismatch-chat-3",
        to: "+12125550103",
        kind: "transactional",
        text: "Dinner is at 8pm.",
        timeZone: NY,
      },
    ]);
    await q.drain();

    await sql!`
      update platform.outbound
      set status = 'unknown_acceptance', provider_message_id = null, chat_id = null, sent_at = null, ended_at = null,
          to_address = '+12125550103', body = 'Dinner is at 8pm.', in_doubt = true
      where id = 'mismatch-chat-3'
    `;

    await q.drain();
    const [afterMismatch] = await sql!<{ status: string; provider_message_id: string | null; chat_id: string | null }[]>`
      select status, provider_message_id, chat_id from platform.outbound where id = 'mismatch-chat-3'
    `;
    expect(afterMismatch).toEqual({ status: "unknown_acceptance", provider_message_id: null, chat_id: null });

    await q.drain();
    const [afterValid] = await sql!<{ status: string; provider_message_id: string | null; chat_id: string | null }[]>`
      select status, provider_message_id, chat_id from platform.outbound where id = 'mismatch-chat-3'
    `;
    expect(afterValid).toEqual({
      status: "delivered",
      provider_message_id: "msg_expected_3",
      chat_id: "chat_expected_3",
    });
  });
});

describe("BlooioAdapter pure receipt and cache invariants", () => {
  test("blank or whitespace providerMessageId and chatId fall back to cache or fail retryable without emitting not_found", async () => {
    const queries: Array<[string, string]> = [];
    const client = {
      async send() {
        return {
          providerMessageId: "  msg_cached_1  ",
          chatId: "  chat_cached_1  ",
          status: "queued" as const,
          transport: "imessage" as const,
        };
      },
      async getMessageStatus(chatId: string, messageId: string) {
        queries.push([chatId, messageId]);
        if (!chatId.trim() || !messageId.trim()) {
          throw new BlooioApiError("route not found", 404);
        }
        return { data: { id: "msg_cached_1", chat_id: "   ", status: "sent", protocol: "imessage" } };
      },
    };

    const adapter = new BlooioAdapter(client as never);
    const uncachedBlankId = await adapter
      .receipt({
        to: "+12125550101",
        text: "hello",
        idempotencyKey: "tn:uncached-1",
        providerMessageId: "   ",
      })
      .catch(e => e);
    expect(uncachedBlankId).toBeInstanceOf(ChannelSendError);
    expect(uncachedBlankId.failure).toBe("retryable");
    expect(uncachedBlankId.code).not.toBe("not_found");

    const uncachedBlankChat = await adapter
      .receipt({
        to: "chat:   ",
        text: "hello",
        idempotencyKey: "tn:uncached-2",
        providerMessageId: "msg_123",
      })
      .catch(e => e);
    expect(uncachedBlankChat).toBeInstanceOf(ChannelSendError);
    expect(uncachedBlankChat.failure).toBe("retryable");
    expect(uncachedBlankChat.code).not.toBe("not_found");
    expect(queries).toEqual([]);

    await adapter.send({
      to: "chat:   ",
      text: "hello",
      idempotencyKey: "tn:cached-1",
    });

    const recovered = await adapter.receipt({
      to: "chat:   ",
      chatId: "   ",
      providerMessageId: "   ",
      text: "hello",
      idempotencyKey: "tn:cached-1",
    });
    expect(queries).toEqual([["chat_cached_1", "msg_cached_1"]]);
    expect(recovered).toEqual({
      providerMessageId: "msg_cached_1",
      chatId: "chat_cached_1",
      status: "sent",
      transport: "imessage",
    });
  });

  test("array payloads and mismatched message or chat ids in getMessageStatus fail retryable while uncached 404 stays not_found", async () => {
    let payload: unknown = [{ status: "delivered" }];
    const client = {
      async getMessageStatus() {
        if (payload === "404") throw new BlooioApiError("not found", 404);
        return payload;
      },
    };
    const adapter = new BlooioAdapter(client as never);

    const arrayRoot = await adapter
      .receipt({
        to: "+12125550101",
        text: "hello",
        idempotencyKey: "tn:arr-1",
        providerMessageId: "msg_10",
      })
      .catch(e => e);
    expect(arrayRoot).toBeInstanceOf(ChannelSendError);
    expect(arrayRoot.failure).toBe("retryable");

    payload = { data: [{ status: "delivered" }] };
    const arrayData = await adapter
      .receipt({
        to: "+12125550101",
        text: "hello",
        idempotencyKey: "tn:arr-2",
        providerMessageId: "msg_10",
      })
      .catch(e => e);
    expect(arrayData).toBeInstanceOf(ChannelSendError);
    expect(arrayData.failure).toBe("retryable");

    payload = { data: { message_id: "msg_different", status: "delivered" } };
    const mismatch = await adapter
      .receipt({
        to: "+12125550101",
        text: "hello",
        idempotencyKey: "tn:mismatch-1",
        providerMessageId: "msg_10",
      })
      .catch(e => e);
    expect(mismatch).toBeInstanceOf(ChannelSendError);
    expect(mismatch.failure).toBe("retryable");

    payload = { data: { id: "msg_10", chat_id: "chat_different", status: "delivered" } };
    const chatMismatch = await adapter
      .receipt({
        to: "chat:chat_10",
        text: "hello",
        idempotencyKey: "tn:mismatch-chat-1",
        providerMessageId: "msg_10",
        chatId: "chat_10",
      })
      .catch(e => e);
    expect(chatMismatch).toBeInstanceOf(ChannelSendError);
    expect(chatMismatch.failure).toBe("retryable");

    payload = "404";
    const uncached404 = await adapter
      .receipt({
        to: "+12125550101",
        text: "hello",
        idempotencyKey: "tn:never-sent",
        providerMessageId: "msg_never",
      })
      .catch(e => e);
    expect(uncached404).toBeInstanceOf(ChannelSendError);
    expect(uncached404.code).toBe("not_found");
  });

  test("updating an existing idempotency key at cache capacity preserves unrelated cached entries and ignores blank providerMessageId", async () => {
    let nextId = "msg_0";
    const queriedIds: string[] = [];
    const client = {
      async send() {
        return {
          providerMessageId: nextId,
          status: "queued" as const,
        };
      },
      async getMessageStatus(_chatId: string, messageId: string) {
        queriedIds.push(messageId);
        return { data: { id: messageId, status: "sent" } };
      },
    };

    const adapter = new BlooioAdapter(client as never);
    for (let i = 0; i < 1024; i++) {
      nextId = `msg_${i}`;
      await adapter.send({
        to: "+12125550101",
        text: "hi",
        idempotencyKey: `tn:key-${i}`,
      });
    }

    nextId = "msg_500_replayed";
    await adapter.send({
      to: "+12125550101",
      text: "hi",
      idempotencyKey: "tn:key-500",
    });

    nextId = "   ";
    await adapter.send({
      to: "+12125550101",
      text: "hi",
      idempotencyKey: "tn:key-500",
    });

    const firstStillCached = await adapter.receipt({
      to: "+12125550101",
      text: "hi",
      idempotencyKey: "tn:key-0",
    });
    expect(firstStillCached.providerMessageId).toBe("msg_0");

    const replayedStillCached = await adapter.receipt({
      to: "+12125550101",
      text: "hi",
      idempotencyKey: "tn:key-500",
    });
    expect(replayedStillCached.providerMessageId).toBe("msg_500_replayed");
    expect(queriedIds).toEqual(["msg_0", "msg_500_replayed"]);
  });
});
