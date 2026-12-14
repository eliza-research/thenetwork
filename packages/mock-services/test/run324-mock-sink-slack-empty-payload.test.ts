import { describe, expect, test } from "vitest";
import { handleWebhooksSinkRequest } from "../src/services/webhooks-sink.ts";

describe("mock-sink-slack-empty-payload", () => {
  test("mock-sink-slack-empty-payload", async () => {
    const ctx = { state: { webhooksSink: { alerts: [], opsHeartbeats: [], backupHeartbeats: [] } }, registry: { clock: { now: () => 1000 } } } as never;
    const empty = await handleWebhooksSinkRequest(ctx, new Request("http://mock.local/webhooks-sink/slack", { method: "POST", body: "{}" }), new URL("http://mock.local/webhooks-sink/slack"));
    expect(empty?.response.status).toBe(400);
    const real = await handleWebhooksSinkRequest(ctx, new Request("http://mock.local/webhooks-sink/slack", { method: "POST", body: JSON.stringify({ text: "alert" }) }), new URL("http://mock.local/webhooks-sink/slack"));
    expect(real?.response.status).toBe(200);
  });
});
