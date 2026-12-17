import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("devices telemetry non-finite values", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  it("a non-finite tempC or batteryPct does not poison the device record", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);

    const post = (rawBody: string) =>
      fetch(`${mock.url}/_mock/devices/telemetry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });

    // JSON.parse turns 1e999 into Infinity; this used to store tempC: Infinity
    // on the record, which serializes back as null.
    const hot = await post('{"serial":"IOS-TWIN-0001","tempC":1e999}');
    expect(hot.status).toBe(200);
    const hotBody = (await hot.json()) as {
      device: { batteryPct: number; tempC: number };
      wdaBatteryLevel: number;
    };
    expect(hotBody.device.tempC).toBe(31.2);

    const drained = await post('{"serial":"IOS-TWIN-0001","batteryPct":-1e999,"tempC":-1e999}');
    expect(drained.status).toBe(200);
    const drainedBody = (await drained.json()) as {
      device: { batteryPct: number; tempC: number };
      wdaBatteryLevel: number;
    };
    expect(drainedBody.device.batteryPct).toBe(86);
    expect(drainedBody.device.tempC).toBe(31.2);
    expect(drainedBody.wdaBatteryLevel).toBe(0.86);

    // Finite telemetry still applies exactly as before.
    const finite = await post('{"serial":"IOS-TWIN-0001","batteryPct":64,"tempC":33.5}');
    expect(finite.status).toBe(200);
    const finiteBody = (await finite.json()) as {
      device: { batteryPct: number; tempC: number };
      wdaBatteryLevel: number;
    };
    expect(finiteBody.device.batteryPct).toBe(64);
    expect(finiteBody.device.tempC).toBe(33.5);
    expect(finiteBody.wdaBatteryLevel).toBe(0.64);
  });
});
