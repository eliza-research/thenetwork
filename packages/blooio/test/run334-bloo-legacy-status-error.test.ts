import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-legacy-status-error", () => {
  test("bloo-legacy-status-error", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ event: "message.failed", message_id: "m1", chat_id: "c1", timestamp: 1000, error: { code: "undeliverable", message: "no route" } }), 2000);
    expect(ev.kind).toBe("status"); if (ev.kind === "status") { expect(ev.chatId).toBe("c1"); expect(ev.errorCode).toBe("undeliverable"); expect(ev.errorMessage).toBe("no route"); }
    const ev2 = parseBlooioWebhook(JSON.stringify({ event: "message.sent", message_id: "m2", timestamp: 1000 }), 2000); if (ev2.kind === "status") { expect(ev2.status).toBe("sent"); expect(ev2.errorCode).toBeUndefined(); }
  });
});
