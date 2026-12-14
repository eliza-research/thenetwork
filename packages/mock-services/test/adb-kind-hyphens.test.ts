import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("ADB action kind spellings", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function action(body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  }

  it("reads hyphenated action kinds as the underscore forms", async () => {
    const dump = await action({ kind: "ui-dump" });
    expect(dump.status).toBe(200);
    expect(dump.data.kind).toBe("ui_dump");
    expect(String(dump.data.xml)).toContain("<hierarchy");

    const launch = await action({ kind: "Launch-App", package: "com.example.app" });
    expect(launch.status).toBe(200);
    expect(launch.data.kind).toBe("launch_app");
    expect(launch.data.package).toBe("com.example.app");

    const tap = await action({ kind: "tap", x: 10, y: 20 });
    expect(tap.status).toBe(200);
    expect(tap.data.kind).toBe("tap");

    const invalid = await action({ kind: "reboot-device" });
    expect(invalid.status).toBe(400);
    expect(invalid.data.error).toBe("invalid_action_kind");
  });
});
