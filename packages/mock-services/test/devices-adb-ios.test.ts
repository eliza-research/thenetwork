import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 11, 6, 16, 0, 0) });
  await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
});

afterAll(async () => {
  await mock.stop(true);
});

async function adbAction(serial: string): Promise<Response> {
  return fetch(`${mock.url}/wda/adb/${serial}/action`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "tap", x: 10, y: 20 }),
  });
}

describe("adb action device platform", () => {
  test("refuses ADB actions for the iOS twin device", async () => {
    const ios = await adbAction("IOS-TWIN-0001");
    expect(ios.status).toBe(404);
    const android = await adbAction("ANDROID-TWIN-0001");
    expect(android.status).toBe(200);
  });
});
