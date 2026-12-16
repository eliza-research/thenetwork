import { describe, expect, it } from "vitest";
import { handleDevicesRequest } from "../src/services/devices.ts";

const ctx = {
  state: { wda: { sessions: new Map(), actions: [], batteryLevel: 1 } },
  registry: { clock: { now: () => 0 } },
} as never;

async function swipe(body: Record<string, unknown>) {
  const url = new URL("http://mock/wda/adb/ANDROID-TWIN-0001/action");
  const req = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "swipe", ...body }),
  });
  const res = await handleDevicesRequest(ctx, req, url);
  return res?.response.status;
}

describe("devices swipe coordinates", () => {
  it("refuses a negative swipe coordinate, as tap already does", async () => {
    expect(await swipe({ x1: -5, y1: 10, x2: 50, y2: 10 })).toBe(400);
    expect(await swipe({ x1: 5, y1: 10, x2: 50, y2: -1 })).toBe(400);
  });

  it("still accepts a non-negative swipe", async () => {
    expect(await swipe({ x1: 0, y1: 10, x2: 50, y2: 10 })).toBe(200);
  });
});
