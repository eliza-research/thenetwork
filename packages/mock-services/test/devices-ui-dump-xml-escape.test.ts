import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("ADB ui_dump XML escaping", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  async function adbAction(
    mock: MockServicesServer,
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("escapes a package name containing XML metacharacters in the ui_dump hierarchy", async () => {
    const mock = await startMockServices({ port: 0, seed: 42 });
    servers.push(mock);

    const launch = await adbAction(mock, {
      kind: "launch_app",
      package: 'x"/><node evil="1',
    });
    assert.equal(launch.status, 200);

    const dump = await adbAction(mock, { kind: "ui_dump" });
    assert.equal(dump.status, 200);
    const xml = String(dump.json.xml);
    assert.ok(
      xml.includes('package="x&quot;/&gt;&lt;node evil=&quot;1"'),
      `expected escaped package attribute, got: ${xml}`,
    );
    assert.ok(!xml.includes("<node evil="), `injected node leaked into XML: ${xml}`);
  });

  it("keeps a plain package name unchanged in the ui_dump hierarchy", async () => {
    const mock = await startMockServices({ port: 0, seed: 42 });
    servers.push(mock);

    const dump = await adbAction(mock, { kind: "ui_dump" });
    assert.equal(dump.status, 200);
    assert.ok(String(dump.json.xml).includes('package="com.android.chrome"'));
  });
});
