import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";
const NOW_MS = 1_760_000_000_000;
describe("parseBlooioWebhook own typing echo", () => {
  test("an outbound typing event is ignored like an own reaction", () => {
    for (const direction of ["outbound", " Outbound "]) {
      const ev = parseBlooioWebhook(JSON.stringify({ id: "evt_t1", type: "typing.started", created_at: NOW_MS,
        data: { sender: "+12125550101", chat_id: "chat_1", direction } }), NOW_MS);
      expect(ev.kind).toBe("ignored");
    }
  });
  test("an inbound typing event still parses", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "evt_t2", type: "typing.stopped", created_at: NOW_MS,
      data: { sender: "+12125550101", chat_id: "chat_1", direction: "inbound" } }), NOW_MS);
    expect(ev.kind).toBe("typing");
    if (ev.kind === "typing") expect(ev.state).toBe("stopped");
  });
});
