import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-typing-contact-phone-number", () => {
  test("bloo-typing-contact-phone-number", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "typing.started", data: { contact: { phone_number: "+12125550101" }, chat_id: "chat9" } }), 1760000000000);
    expect(ev.kind).toBe("typing");
    if (ev.kind === "typing") expect(ev.from).toBe("+12125550101");
    const precedence = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "typing.started", data: { sender: "+12125550103", contact: { phone_number: "+12125550104" }, chat_id: "chat9" } }), 1760000000000);
    expect(precedence.kind).toBe("typing");
    if (precedence.kind === "typing") expect(precedence.from).toBe("+12125550103");
    const topLevel = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "typing.started", data: { phone_number: "+12125550105", chat_id: "chat9" } }), 1760000000000);
    expect(topLevel.kind).toBe("ignored");
  });
});
