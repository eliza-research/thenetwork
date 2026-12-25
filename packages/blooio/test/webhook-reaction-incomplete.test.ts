import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

// A tapback counts as engagement that resets conversation allowances, so a
// reaction event naming no reaction or no target message must not parse as
// one: it would reset allowances on an empty payload, and every such event
// from one sender would share a dedupe key. Typing events already require
// their identifying fields; reactions must too.
const NOW_MS = 1_760_000_000_000;
const parse = (data: Record<string, unknown>) =>
  parseBlooioWebhook(
    JSON.stringify({ id: "evt_1", type: "message.reaction", created_at: NOW_MS, data }),
    NOW_MS,
  );

describe("parseBlooioWebhook incomplete reactions", () => {
  test("a reaction with no reaction or no target is ignored", () => {
    expect(parse({ sender: "+12125550101", chat_id: "chat_1" }).kind).toBe("ignored");
    expect(parse({ sender: "+12125550101", chat_id: "chat_1", reaction: "  ", target_message_id: "msg_9" }).kind).toBe("ignored");
    expect(parse({ sender: "+12125550101", chat_id: "chat_1", reaction: "love" }).kind).toBe("ignored");
  });

  test("a complete reaction still parses", () => {
    const ev = parse({ sender: "+12125550101", chat_id: "chat_1", reaction: "love", target_message_id: "msg_9" });
    expect(ev.kind).toBe("reaction");
    if (ev.kind === "reaction") {
      expect(ev.reaction).toBe("love");
      expect(ev.targetMessageId).toBe("msg_9");
    }
  });
});
