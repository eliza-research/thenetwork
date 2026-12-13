import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock NYS SLA offset", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("pages past the first venue and reports the total", async () => {
    const mock = await startMockServices({ seed: 272 });
    servers.push(mock);
    const res = await fetch(`${mock.url}/discovery/nys_sla?$limit=1&$offset=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-total-count")).toBe("3");
    const rows = await res.json() as Array<{ dba_name: string; license_serial_number: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dba_name).toBe("Prospect Books & Tea");
    expect(rows[0]?.license_serial_number).toContain("-2001");
  });
});
