import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock device trimming and telemetry guards", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("padded serial and platform reach the Android twin; NaN battery is ignored", async () => {
    const mock = await startMockServices({ seed: 276 });
    servers.push(mock);
    const post = (body: unknown) => fetch(`${mock.url}/_mock/devices/telemetry`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const res = await post({ serial: " ANDROID-TWIN-0001 ", batteryPct: 55 });
    expect(res.status).toBe(200);
    expect((await res.json() as { device: { batteryPct: number } }).device.batteryPct).toBe(55);
    const byPlatform = await post({ platform: " android ", batteryPct: 56 });
    expect((await byPlatform.json() as { device: { serial: string } }).device.serial).toBe("ANDROID-TWIN-0001");
    const nan = await post({ serial: "ANDROID-TWIN-0001", batteryPct: Number.NaN });
    expect((await nan.json() as { device: { batteryPct: number } }).device.batteryPct).toBe(56);
  });
});
