import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("devices twin ADB serial decoding", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("answers a malformed percent-encoded serial with 404, not a URIError", async () => {
    const res = await fetch(`${mock.url}/wda/adb/%E0%A4%A/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "tap", x: 1, y: 1 }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("not found");
  });

  it("still serves a well-formed encoded serial", async () => {
    const res = await fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "tap", x: 1, y: 1 }),
    });
    expect(res.status).toBe(200);
  });
});
