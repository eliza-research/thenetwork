import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("LinkedIn people search total", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42 }); });
  afterAll(async () => { await mock.stop(true); });

  it("reports the full match count when the page is truncated", async () => {
    const res = await fetch(`${mock.url}/mock/social/linkedin/v2/people?limit=1`);
    const json = (await res.json()) as { elements: unknown[]; total: number };
    expect(json.elements).toHaveLength(1);
    expect(json.total).toBeGreaterThan(1);
  });
});
