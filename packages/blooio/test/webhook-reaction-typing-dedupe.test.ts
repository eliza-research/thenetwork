import { describe, expect, test } from "vitest";
import { dedupeKeysFor, parseBlooioWebhook } from "../src/blooio/webhook.ts";

const NOW_MS = 1_760_000_000_000;

function keysFor(body: Record<string, unknown>): string[] {
  return dedupeKeysFor(parseBlooioWebhook(JSON.stringify(body), NOW_MS));
}

describe("dedupeKeysFor reaction and typing events", () => {
  test("an envelope-less reaction still yields a dedupe key", () => {
    const body = {
      type: "message.reaction",
      created_at: NOW_MS,
      data: { sender: "+12125550101", chat_id: "chat_1", reaction: "love", target_message_id: "msg_9" },
    };
    expect(keysFor(body)).toEqual([`rx:chat_1:+12125550101:msg_9:love:${NOW_MS}`]);
    expect(keysFor(body)).toEqual(keysFor(body));
  });

  test("an envelope-less typing event still yields a dedupe key", () => {
    const body = {
      type: "typing.started",
      created_at: NOW_MS,
      data: { sender: "+12125550101", chat_id: "chat_1" },
    };
    expect(keysFor(body)).toEqual([`ty:chat_1:+12125550101:started:${NOW_MS}`]);
  });

  test("a later identical reaction is a different event", () => {
    const base = {
      type: "message.reaction",
      data: { sender: "+12125550101", chat_id: "chat_1", reaction: "love", target_message_id: "msg_9" },
    };
    expect(keysFor({ ...base, created_at: NOW_MS })).not.toEqual(keysFor({ ...base, created_at: NOW_MS + 60_000 }));
  });
});
