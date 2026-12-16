import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("ADB keyevent and scrcpy_cmd payloads", () => {
  let mock: MockServicesServer;
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(Date.UTC(2026, 10, 1)), seed: 42 });
  });
  afterAll(async () => { await mock.stop(true); });

  const act = async (body: Record<string, unknown>) => {
    const res = await fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: string } };
  };

  it("a keyevent with no key is refused, not logged as done", async () => {
    const r = await act({ kind: "keyevent" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("missing_key");
  });

  it("a scrcpy_cmd with no command is refused", async () => {
    const r = await act({ kind: "scrcpy_cmd", cmd: "  " });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("missing_command");
  });

  it("named payloads still run", async () => {
    expect((await act({ kind: "keyevent", key: "KEYCODE_BACK" })).status).toBe(200);
    expect((await act({ kind: "scrcpy_cmd", command: "record" })).status).toBe(200);
  });
});
