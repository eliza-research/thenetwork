import { describe, expect, test } from "vitest";
import { dedupeKeysFor, parseBlooioWebhook } from "../src/blooio/webhook.ts";

const NOW_MS = 1_760_000_000_000;
const keysFor = (body: Record<string, unknown>) => dedupeKeysFor(parseBlooioWebhook(JSON.stringify(body), NOW_MS));

describe("dedupeKeysFor field boundaries", () => {
  test("a colon in a reaction chat id does not forge another sender's key", () => {
    const a = keysFor({ type: "message.reaction", created_at: NOW_MS, data: { sender: "c", chat_id: "a:b", reaction: "love", target_message_id: "msg_9" } });
    const b = keysFor({ type: "message.reaction", created_at: NOW_MS, data: { sender: "b:c", chat_id: "a", reaction: "love", target_message_id: "msg_9" } });
    expect(a).not.toEqual(b);
  });

  test("a colon in a typing chat id does not forge another sender's key", () => {
    const a = keysFor({ type: "typing.started", created_at: NOW_MS, data: { sender: "c", chat_id: "a:b" } });
    const b = keysFor({ type: "typing.started", created_at: NOW_MS, data: { sender: "b:c", chat_id: "a" } });
    expect(a).not.toEqual(b);
  });

  test("ordinary ids keep their old key spelling", () => {
    expect(keysFor({ type: "typing.started", created_at: NOW_MS, data: { sender: "+12125550101", chat_id: "chat_1" } }))
      .toEqual([`ty:chat_1:+12125550101:started:${NOW_MS}`]);
  });
});
