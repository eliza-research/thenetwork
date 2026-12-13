import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock Luma/Eventbrite discovery totals", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("reports total_count and has_more for a truncated page", async () => {
    const mock = await startMockServices({ seed: 270 });
    servers.push(mock);
    for (const source of ["luma", "eventbrite"]) {
      const res = await fetch(`${mock.url}/discovery/${source}/nyc?limit=1`);
      expect(res.status).toBe(200);
      const body = await res.json() as { events: unknown[]; total_count: number; has_more: boolean };
      expect(body.events).toHaveLength(1);
      expect(body.total_count).toBeGreaterThanOrEqual(1);
      expect(body.has_more).toBe(body.total_count > body.events.length);
    }
  });
});
