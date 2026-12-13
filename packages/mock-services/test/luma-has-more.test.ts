import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Luma list has_more", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42 }); });
  afterAll(async () => { await mock.stop(true); });

  it("a truncated page reports has_more, a full page does not", async () => {
    const one = await (await fetch(`${mock.url}/events/luma/v1/events/list?pagination_limit=1`)).json() as
      { entries: unknown[]; has_more: boolean };
    expect(one.entries).toHaveLength(1);
    expect(one.has_more).toBe(true);
    const all = await (await fetch(`${mock.url}/events/luma/v1/events/list?pagination_limit=100`)).json() as
      { entries: unknown[]; has_more: boolean };
    expect(all.entries.length).toBeGreaterThan(1);
    expect(all.has_more).toBe(false);
  });
});
