import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("beacon query counts", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42 }); });
  afterAll(async () => { await mock.stop(true); });

  it("counts an event or brand named like an Object prototype member", async () => {
    const sent = await fetch(`${mock.url}/beacon/v1/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: [
        { event: "__proto__", brand: "constructor" },
        { event: "__proto__", brand: "constructor" },
        { event: "page_view", brand: "ntwrk" },
      ] }),
    });
    expect(sent.status).toBe(202);

    const body = await (await fetch(`${mock.url}/beacon/v1/query`)).json() as {
      byEvent: Record<string, number>;
      byBrand: Record<string, number>;
    };
    expect(body.byEvent["__proto__"]).toBe(2);
    expect(body.byEvent["page_view"]).toBe(1);
    expect(body.byBrand["constructor"]).toBe(2);
    expect(body.byBrand["ntwrk"]).toBe(1);
  });
});
