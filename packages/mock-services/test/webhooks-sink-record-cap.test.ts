import { describe, expect, test } from "vitest";
import { handleWebhooksSinkRequest } from "../src/services/webhooks-sink.ts";

function makeCtx() {
  const state = {
    webhooksSink: {
      alerts: [] as Array<{ body: Record<string, unknown> }>,
      opsHeartbeats: [] as unknown[],
      backupHeartbeats: [] as unknown[],
    },
  };
  const ctx = {
    state,
    registry: { clock: { now: () => 1_000 } },
    chaos: {},
    webhooks: {},
    baseUrl: "http://mock.local",
  };
  return { ctx: ctx as never, state };
}

describe("webhooks sink recorded history", () => {
  test("alerts and heartbeats keep only the newest 500 records, like the event log", async () => {
    const { ctx, state } = makeCtx();
    for (let i = 0; i < 505; i += 1) {
      const res = await handleWebhooksSinkRequest(
        ctx,
        new Request("http://mock.local/ops/alert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ n: i }),
        }),
        new URL("http://mock.local/ops/alert"),
      );
      expect(res?.response.status).toBe(200);
    }
    expect(state.webhooksSink.alerts).toHaveLength(500);
    expect(state.webhooksSink.alerts[0]?.body).toEqual({ n: 5 });
    expect(state.webhooksSink.alerts.at(-1)?.body).toEqual({ n: 504 });

    for (let i = 0; i < 505; i += 1) {
      await handleWebhooksSinkRequest(
        ctx,
        new Request("http://mock.local/ops/heartbeat"),
        new URL("http://mock.local/ops/heartbeat"),
      );
      await handleWebhooksSinkRequest(
        ctx,
        new Request("http://mock.local/backup/heartbeat"),
        new URL("http://mock.local/backup/heartbeat"),
      );
    }
    expect(state.webhooksSink.opsHeartbeats).toHaveLength(500);
    expect(state.webhooksSink.backupHeartbeats).toHaveLength(500);
  });
});
