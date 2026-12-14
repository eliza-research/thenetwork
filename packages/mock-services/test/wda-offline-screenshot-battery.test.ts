import { describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

describe("wda offline screenshot and batteryInfo", () => {
  test("refuses screenshot and batteryInfo while the iOS device is offline", async () => {
    const mock = await startMockServices({ port: 0 });
    try {
      const onlineShot = await fetch(`${mock.url}/wda/screenshot`);
      expect(onlineShot.status).toBe(200);
      const telemetry = await fetch(`${mock.url}/ios/devices/IOS-TWIN-0001/telemetry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ online: false }),
      });
      expect(telemetry.status).toBe(200);
      for (const path of ["/wda/screenshot", "/wda/wda/batteryInfo"]) {
        const res = await fetch(`${mock.url}${path}`);
        expect(res.status, path).toBe(503);
        const body = (await res.json()) as { value?: { error?: string } };
        expect(body.value?.error, path).toBe("device_offline");
      }
    } finally {
      await mock.stop(true);
    }
  });
});
