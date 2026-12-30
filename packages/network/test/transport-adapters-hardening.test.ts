import { expect, test } from "vitest";
import {
  BlooioAdapter,
  McpInboxAdapter,
  TwilioSmsRcsAdapter,
  WebPwaEmailAdapter,
} from "../src/transport/adapters.ts";
import type { AdapterSendRequest } from "../src/transport/types.ts";

function makeReq(idempotencyKey = "idem-1"): AdapterSendRequest {
  return {
    atMs: Date.UTC(2026, 9, 20, 12),
    message: {
      idempotencyKey,
      personId: "person-1",
      brand: "friendship",
      recipient: "+12125550199",
      text: "Hello there!",
    },
    senderPool: {
      brand: "friendship",
      phoneNumber: "+12125550100",
      emailFrom: "hello@example.test",
      campaignId: "camp-1",
      rcsAgentId: "rcs-1",
      whatsappSenderId: "wa-1",
    },
  };
}

test("postJson handles JSON null / array / non-JSON 200 responses without throwing or fabricating success", async () => {
  const nullFetch: typeof fetch = async () =>
    new Response("null", { status: 200, headers: { "content-type": "application/json" } });
  const htmlFetch: typeof fetch = async () =>
    new Response("<html>portal</html>", { status: 200, headers: { "content-type": "text/html" } });

  const blooioNull = new BlooioAdapter({ baseUrl: "http://mock.invalid", fetchImpl: nullFetch });
  const resNull = await blooioNull.send(makeReq("k-null"));
  expect(resNull.ok).toBe(false);

  const blooioHtml = new BlooioAdapter({ baseUrl: "http://mock.invalid", fetchImpl: htmlFetch });
  const resHtml = await blooioHtml.send(makeReq("k-html"));
  expect(resHtml.ok).toBe(false);

  const twilioNull = new TwilioSmsRcsAdapter({ baseUrl: "http://mock.invalid", mode: "sms", fetchImpl: nullFetch });
  const resTwilio = await twilioNull.send(makeReq("k-tw"));
  expect(resTwilio.ok).toBe(false);
});

test("custom adapter headers cannot override content-type or idempotency-key (even case-insensitively)", async () => {
  let seenHeaders: Headers | null = null;
  const captureFetch: typeof fetch = async (_input, init) => {
    seenHeaders = new Headers(init?.headers);
    return new Response(JSON.stringify({ ok: true, message: { id: "msg-1" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const adapter = new TwilioSmsRcsAdapter({
    baseUrl: "http://mock.invalid",
    mode: "sms",
    fetchImpl: captureFetch,
    headers: {
      "Idempotency-Key": "spoofed-key",
      "Content-Type": "text/plain",
      "X-Custom": "kept",
    },
  });
  const res = await adapter.send(makeReq("real-key"));
  expect(res.ok).toBe(true);
  expect(seenHeaders!.get("idempotency-key")).toBe("real-key:twilio_sms");
  expect(seenHeaders!.get("content-type")).toBe("application/json");
  expect(seenHeaders!.get("x-custom")).toBe("kept");
});

test("McpInboxAdapter and WebPwaEmailAdapter do not poison seenKeys/delivered when sink.deliver() throws", async () => {
  let mcpAttempts = 0;
  const mcp = new McpInboxAdapter({
    sink: {
      async deliver() {
        mcpAttempts++;
        if (mcpAttempts === 1) throw new Error("transient sink failure");
      },
    },
  });
  const firstMcp = await mcp.send(makeReq("mcp-retry-1"));
  expect(firstMcp.ok).toBe(false);
  expect(mcp.delivered).toHaveLength(0);
  const secondMcp = await mcp.send(makeReq("mcp-retry-1"));
  expect(secondMcp.ok).toBe(true);
  expect(mcpAttempts).toBe(2);
  expect(mcp.delivered).toHaveLength(1);

  let webAttempts = 0;
  const web = new WebPwaEmailAdapter({
    sink: {
      async deliver() {
        webAttempts++;
        if (webAttempts === 1) throw new Error("transient web sink failure");
      },
    },
  });
  const firstWeb = await web.send(makeReq("web-retry-1"));
  expect(firstWeb.ok).toBe(false);
  expect(web.delivered).toHaveLength(0);
  const secondWeb = await web.send(makeReq("web-retry-1"));
  expect(secondWeb.ok).toBe(true);
  expect(webAttempts).toBe(2);
  expect(web.delivered).toHaveLength(1);
});

test("BlooioAdapter treats whitespace-only baseUrl as unavailable and fails closed on send()", async () => {
  const adapter = new BlooioAdapter({ baseUrl: "   " });
  expect(adapter.isAvailable({})).toBe(false);
  const res = await adapter.send(makeReq("ws-url"));
  expect(res.ok).toBe(false);
  expect(res.errorCode).toBe("BLOOIO_UNCONFIGURED");
});

test("McpInboxAdapter and WebPwaEmailAdapter coalesce concurrent sends with the same idempotencyKey without duplicate delivery", async () => {
  let releaseMcp!: () => void;
  let mcpCalls = 0;
  const mcp = new McpInboxAdapter({
    sink: {
      deliver: () =>
        new Promise<void>((resolve) => {
          mcpCalls++;
          releaseMcp = resolve;
        }),
    },
  });
  const p1 = mcp.send(makeReq("mcp-concurrent-1"));
  const p2 = mcp.send(makeReq("mcp-concurrent-1"));
  releaseMcp();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1.ok).toBe(true);
  expect(r2.ok).toBe(true);
  expect(mcpCalls).toBe(1);
  expect(mcp.delivered).toHaveLength(1);

  let releaseWeb!: () => void;
  let webCalls = 0;
  const web = new WebPwaEmailAdapter({
    sink: {
      deliver: () =>
        new Promise<void>((resolve) => {
          webCalls++;
          releaseWeb = resolve;
        }),
    },
  });
  const w1 = web.send(makeReq("web-concurrent-1"));
  const w2 = web.send(makeReq("web-concurrent-1"));
  releaseWeb();
  const [wr1, wr2] = await Promise.all([w1, w2]);
  expect(wr1.ok).toBe(true);
  expect(wr2.ok).toBe(true);
  expect(webCalls).toBe(1);
  expect(web.delivered).toHaveLength(1);
});
