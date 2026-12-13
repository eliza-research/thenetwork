import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("devices swipe coords", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("negative swipe coordinates refuse", async () => {
    const serials = await (await fetch(`${mock.url}/wda/adb/devices`)).json() as { devices: Array<{ serial: string }> };
    const serial = serials.devices[0]!.serial;
    const bad = await post(`/wda/adb/${serial}/action`, { kind: "swipe", x1: -1, y1: 0, x2: 10, y2: 10 });
    expect(bad.status).toBe(400);
    const ok = await post(`/wda/adb/${serial}/action`, { kind: "swipe", x1: 0, y1: 0, x2: 10, y2: 10 });
    expect(ok.status).toBe(200);
  });
});
