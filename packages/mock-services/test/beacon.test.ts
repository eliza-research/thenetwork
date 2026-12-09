import { describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.ts";

describe("beacon query counters", () => {
  it("counts __proto__ and constructor brand/event names numerically", async () => {
    const mock = await startMockServices({ port: 0, seed: 42 });
    try {
      const campaign = "proto-count-test";
      const ingest = await fetch(`${mock.url}/beacon/v1/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          events: [
            { brand: "__proto__", event: "__proto__", utmCampaign: campaign },
            { brand: "constructor", event: "constructor", utmCampaign: campaign },
            { brand: "__proto__", event: "constructor", utmCampaign: campaign },
          ],
        }),
      });
      expect(ingest.status).toBe(202);

      const query = (await (
        await fetch(`${mock.url}/beacon/v1/query?utmCampaign=${campaign}`)
      ).json()) as {
        total: number;
        byEvent: Record<string, number>;
        byBrand: Record<string, number>;
      };

      expect(query.total).toBe(3);
      expect(query.byBrand["__proto__"]).toBe(2);
      expect(query.byBrand["constructor"]).toBe(1);
      expect(query.byEvent["__proto__"]).toBe(1);
      expect(query.byEvent["constructor"]).toBe(2);
      for (const counts of [query.byBrand, query.byEvent]) {
        const values = Object.values(counts);
        expect(values.every((value) => typeof value === "number")).toBe(true);
        expect(values.reduce((sum, value) => sum + value, 0)).toBe(query.total);
      }
    } finally {
      await mock.stop(true);
    }
  });
});
