import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("mock-services ADB device platform guard", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects ADB actions addressed to the iOS twin without mutating it", async () => {
    const listed = (await (await fetch(`${mock.url}/wda/adb/devices`)).json()) as {
      devices: Array<{ serial: string; platform: string }>;
    };
    expect(listed.devices.map((d) => d.serial)).toEqual(["ANDROID-TWIN-0001"]);

    const res = await fetch(`${mock.url}/wda/adb/IOS-TWIN-0001/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "launch_app", package: "com.example.should-not-launch" }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("IOS-TWIN-0001");

    const telemetry = (await (await fetch(`${mock.url}/_mock/devices/telemetry?serial=IOS-TWIN-0001`)).json()) as {
      device: { lastBundleOrPackage: string; actionLog: unknown[] };
    };
    expect(telemetry.device.lastBundleOrPackage).toBe("com.apple.mobilesafari");
    expect(telemetry.device.actionLog).toEqual([]);
  });

  it("still accepts ADB actions addressed to the Android twin", async () => {
    const res = await fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "tap", x: 120, y: 240 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; serial: string; kind: string };
    expect(body).toMatchObject({ ok: true, serial: "ANDROID-TWIN-0001", kind: "tap" });
  });
});
