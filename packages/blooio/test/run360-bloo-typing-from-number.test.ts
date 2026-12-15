import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-typing-from-number", () => {
  test("bloo-typing-from-number", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "typing.started", data: { from_number: "+12125550101", chat_id: "chat9" } }), 1760000000000);
    expect(ev.kind).toBe("typing");
    if (ev.kind === "typing") expect(ev.from).toBe("+12125550101");
  });
});
