import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("devices ui dump escape", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("a quoted package name is escaped in the dump", async () => {
    const serials = await (await fetch(`${mock.url}/wda/adb/devices`)).json() as { devices: Array<{ serial: string }> };
    const serial = serials.devices[0]!.serial;
    await post(`/wda/adb/${serial}/action`, { kind: "launch_app", package: 'a"/><evil' });
    const dump = await post(`/wda/adb/${serial}/action`, { kind: "ui_dump" });
    const xml = ((await dump.json()) as { xml: string }).xml;
    expect(xml).toContain("&quot;");
    expect(xml).not.toContain('"/><evil');
  });
});
