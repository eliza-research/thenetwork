import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("mock-services ADB swipe coordinate guard", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects swipe actions with negative coordinates without logging them", async () => {
    for (const payload of [
      { kind: "swipe", x1: -100, y1: 100, x2: 300, y2: 200 },
      { kind: "swipe", x1: 0, y1: 0, x2: 300, y2: -1 },
    ]) {
      const res = await fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error?: string; message?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe("invalid_coordinates");
      expect(body.message).toContain("non-negative finite number");
    }

    const telemetry = (await (await fetch(`${mock.url}/_mock/devices/telemetry?serial=ANDROID-TWIN-0001`)).json()) as {
      device: { actionLog: unknown[] };
    };
    expect(telemetry.device.actionLog).toEqual([]);
  });

  it("still accepts swipe actions with non-negative coordinates", async () => {
    const res = await fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "swipe", x1: 0, y1: 0, x2: 300, y2: 200 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; serial: string; kind: string };
    expect(body).toMatchObject({ ok: true, serial: "ANDROID-TWIN-0001", kind: "swipe" });
  });
});
