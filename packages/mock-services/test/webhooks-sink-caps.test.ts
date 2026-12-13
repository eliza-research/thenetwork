import { describe, expect, test } from "vitest";
import { createSessionState } from "../src/state.ts";
import { handleWebhooksSinkRequest } from "../src/services/webhooks-sink.ts";

describe("webhooks-sink state caps", () => {
  test("heartbeat state is capped at 500", async () => {
    const state = createSessionState("cap-test", 1, 0);
    const ctx = { state, registry: { clock: { now: () => 0 } } } as never;
    for (let i = 0; i < 510; i++) {
      await handleWebhooksSinkRequest(ctx, new Request("http://mock/ops/heartbeat"), new URL("http://mock/ops/heartbeat"));
    }
    expect(state.webhooksSink.opsHeartbeats).toHaveLength(500);
  });
});
