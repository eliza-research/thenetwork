import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock city open-data offset", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("pages past the first venue and reports the total", async () => {
    const mock = await startMockServices({ seed: 273 });
    servers.push(mock);
    for (const path of ["/discovery/opendata/nyc", "/discovery/city_open_data?city=nyc"]) {
      const sep = path.includes("?") ? "&" : "?";
      const res = await fetch(`${mock.url}${path}${sep}$limit=1&$offset=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-total-count")).toBe("3");
      const rows = await res.json() as Array<{ dba: string; camis: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.dba).toBe("Prospect Books & Tea");
      expect(rows[0]?.camis).toBe("NYC-1001");
    }
  });
});
