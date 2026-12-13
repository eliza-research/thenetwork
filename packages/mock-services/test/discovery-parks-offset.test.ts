import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock municipal/parks offset", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("pages past the first row and reports the total", async () => {
    const mock = await startMockServices({ seed: 274 });
    servers.push(mock);
    for (const path of ["/discovery/nyc-parks", "/municipal/nyc.json"]) {
      const first = await fetch(`${mock.url}${path}?$limit=1`);
      const firstRows = await first.json() as Array<{ event_id: string }>;
      const res = await fetch(`${mock.url}${path}?$limit=1&$offset=1`);
      expect(res.status).toBe(200);
      expect(Number(res.headers.get("x-total-count"))).toBeGreaterThan(1);
      const rows = await res.json() as Array<{ event_id: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_id).not.toBe(firstRows[0]?.event_id);
    }
  });
});
