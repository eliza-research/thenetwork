import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

const NOW = 1_760_000_000_000;

describe("parseBlooioWebhook legacy chat_guid", () => {
  test("a 2026-09-01 group message keeps its chat_guid instead of the sender", () => {
    const ev = parseBlooioWebhook(JSON.stringify({
      id: "evt_1", type: "message.received", created_at: NOW,
      data: { id: "msg_1", external_id: "+12125550101", internal_id: "+18087881821", chat_guid: "grp_abc123", is_group: true, text: "hi all" },
    }), NOW);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") {
      expect(ev.chatId).toBe("grp_abc123");
      expect(ev.isGroup).toBe(true);
    }
  });

  test("chat_id still wins over chat_guid when both arrive", () => {
    const ev = parseBlooioWebhook(JSON.stringify({
      id: "evt_2", type: "message.received", created_at: NOW,
      data: { message_id: "msg_2", sender: "+12125550101", chat_id: "chat_new", chat_guid: "grp_old", text: "hi" },
    }), NOW);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.chatId).toBe("chat_new");
  });

  test("typing, reaction and status events read chat_guid too", () => {
    const typing = parseBlooioWebhook(JSON.stringify({
      id: "evt_3", type: "typing.started", created_at: NOW,
      data: { sender: "+12125550101", chat_guid: "grp_abc123" },
    }), NOW);
    expect(typing.kind).toBe("typing");
    if (typing.kind === "typing") expect(typing.chatId).toBe("grp_abc123");

    const reaction = parseBlooioWebhook(JSON.stringify({
      id: "evt_4", type: "message.reaction", created_at: NOW,
      data: { sender: "+12125550101", chat_guid: "grp_abc123", reaction: "love", target_message_id: "msg_1" },
    }), NOW);
    expect(reaction.kind).toBe("reaction");
    if (reaction.kind === "reaction") expect(reaction.chatId).toBe("grp_abc123");

    const status = parseBlooioWebhook(JSON.stringify({
      id: "evt_5", type: "message.delivered", created_at: NOW,
      data: { message_id: "msg_1", chat_guid: "grp_abc123" },
    }), NOW);
    expect(status.kind).toBe("status");
    if (status.kind === "status") expect(status.chatId).toBe("grp_abc123");
  });

  test("a legacy v2 body reads chat_guid", () => {
    const ev = parseBlooioWebhook(JSON.stringify({
      event: "message.received", message_id: "msg_6", external_id: "+12125550101",
      chat_guid: "grp_abc123", is_group: true, text: "hi all",
    }), NOW);
    expect(ev.kind).toBe("message");
    if (ev.kind === "message") expect(ev.chatId).toBe("grp_abc123");
  });
});
