import { describe, expect, test } from "vitest";
import { getWebhooksSinkTwinState, summarizeWebhooksSinkState } from "../src/services/webhooks-sink.ts";

describe("mock-sink-summary-alias", () => {
  test("mock-sink-summary-alias", () => {
    const state = {} as never;
    getWebhooksSinkTwinState(state).events.push({ kind: "alert", method: "POST", path: "/a", receivedAtMs: 0, bodyText: "x", bodyJson: null });
    const summary = summarizeWebhooksSinkState(state) as { recent: Array<{ bodyText: string }> };
    summary.recent[0]!.bodyText = "tampered";
    expect(getWebhooksSinkTwinState(state).events[0]?.bodyText).toBe("x");
  });
});
