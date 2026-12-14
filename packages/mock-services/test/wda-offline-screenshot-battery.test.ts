import { describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

describe("wda offline screenshot and batteryInfo", () => {
  test("refuses screenshot and batteryInfo while the iOS device is offline", async () => {
    const mock = await startMockServices({ port: 0 });
    try {
      const created = (await (
        await fetch(`${mock.url}/wda/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ capabilities: { bundleId: "com.apple.Preferences" } }),
        })
      ).json()) as { sessionId: string };
      const paths = [
        `/wda/session/${created.sessionId}/screenshot`,
        `/wda/session/${created.sessionId}/wda/batteryInfo`,
      ];
      for (const path of paths) {
        const online = await fetch(`${mock.url}${path}`);
        expect(online.status, path).toBe(200);
      }
      const telemetry = await fetch(`${mock.url}/_mock/devices/telemetry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ serial: "IOS-TWIN-0001", online: false }),
      });
      expect(telemetry.status).toBe(200);
      for (const path of paths) {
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
