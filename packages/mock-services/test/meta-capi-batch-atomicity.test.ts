import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("meta CAPI batch validation", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects a batch with an invalid action_source without recording earlier events", async () => {
    const campaign = await fetch(`${mock.url}/ads/meta/v21.0/act_777/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "CAPI Atomicity", daily_budget: 10_000, status: "ACTIVE" }),
    });
    expect(campaign.status).toBe(200);

    const conversions = async () => {
      const insights = (await (await fetch(`${mock.url}/ads/meta/v21.0/act_777/insights`)).json()) as {
        data: Array<{ actions: Array<{ value: string }> }>;
      };
      return Number(insights.data[0]?.actions[0]?.value ?? "0");
    };
    expect(await conversions()).toBe(0);

    const rejected = await fetch(`${mock.url}/ads/meta/v21.0/123456789/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        data: [
          { event_name: "Lead", action_source: "website" },
          { event_name: "Lead", action_source: "" },
        ],
      }),
    });
    expect(rejected.status).toBe(400);
    // The valid first event must not be recorded when the batch is rejected.
    expect(await conversions()).toBe(0);

    // Mixed valid/invalid batches: non-object entries and a missing
    // action_source must also be rejected in the pre-pass, recording nothing.
    for (const invalid of [null, "Lead", ["Lead"], { event_name: "Lead" }]) {
      const mixed = await fetch(`${mock.url}/ads/meta/v21.0/123456789/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          data: [{ event_name: "Lead", action_source: "website" }, invalid],
        }),
      });
      expect(mixed.status).toBe(400);
      expect(await conversions()).toBe(0);
    }

    const accepted = await fetch(`${mock.url}/ads/meta/v21.0/123456789/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        data: [
          { event_name: "Lead", action_source: "website" },
          { event_name: "Lead", action_source: "website" },
        ],
      }),
    });
    expect(accepted.status).toBe(200);
    expect(await conversions()).toBe(2);
  });
});
