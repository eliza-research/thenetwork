import { describe, expect, test } from "vitest";
import { handleDevicesRequest } from "../src/services/devices.ts";

describe("mock-devices-adb-ios-serial", () => {
  test("mock-devices-adb-ios-serial", async () => {
    const ctx = { state: {}, registry: { clock: { now: () => 1000 } } } as never;
    const ios = await handleDevicesRequest(ctx, new Request("http://mock.local/wda/adb/IOS-TWIN-0001/action", { method: "POST", body: JSON.stringify({ kind: "tap", x: 1, y: 2 }) }), new URL("http://mock.local/wda/adb/IOS-TWIN-0001/action"));
    expect(ios?.response.status).toBe(404);
    const android = await handleDevicesRequest(ctx, new Request("http://mock.local/wda/adb/ANDROID-TWIN-0001/action", { method: "POST", body: JSON.stringify({ kind: "tap", x: 1, y: 2 }) }), new URL("http://mock.local/wda/adb/ANDROID-TWIN-0001/action"));
    expect(android?.response.status).toBe(200);
  });
});
