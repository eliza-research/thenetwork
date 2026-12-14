import { describe, expect, test } from "vitest";
import { dedupeKeysFor, parseBlooioWebhook } from "../src/blooio/webhook.ts";

const NOW_MS = 1_760_000_000_000;
const keysFor = (body: Record<string, unknown>): string[] =>
  dedupeKeysFor(parseBlooioWebhook(JSON.stringify(body), NOW_MS));
const reaction = (chatId: string, sender: string) => ({
  type: "message.reaction", created_at: NOW_MS,
  data: { sender, chat_id: chatId, reaction: "love", target_message_id: "msg_9" },
});
const typing = (chatId: string, sender: string) => ({
  type: "typing.started", created_at: NOW_MS, data: { sender, chat_id: chatId },
});

describe("dedupeKeysFor field collisions", () => {
  test("a colon moved between fields is a different event", () => {
    expect(keysFor(reaction("a:b", "c"))).not.toEqual(keysFor(reaction("a", "b:c")));
    expect(keysFor(typing("a:b", "c"))).not.toEqual(keysFor(typing("a", "b:c")));
    expect(keysFor(reaction("a%3Ab", "c"))).not.toEqual(keysFor(reaction("a:b", "c")));
  });

  test("an ordinary key is unchanged and a retry still dedupes", () => {
    const body = reaction("chat_1", "+12125550101");
    expect(keysFor(body)).toEqual([`rx:chat_1:+12125550101:msg_9:love:${NOW_MS}`]);
    expect(keysFor(body)).toEqual(keysFor(body));
  });
});
