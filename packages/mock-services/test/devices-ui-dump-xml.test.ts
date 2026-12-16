import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("devices ui_dump XML", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop(true);
  });

  it("a package name with markup cannot inject elements into the ui_dump", async () => {
    const mock = await startMockServices({ seed: 7 });
    servers.push(mock);
    const action = (body: Record<string, unknown>) =>
      fetch(`${mock.url}/wda/adb/ANDROID-TWIN-0001/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const launched = await action({ kind: "launch_app", package: 'com.example"/><injected x="1' });
    expect(launched.status).toBe(200);

    const dump = await action({ kind: "ui_dump" });
    expect(dump.status).toBe(200);
    const xml = ((await dump.json()) as { xml: string }).xml;
    expect(xml).not.toContain("<injected");
    expect(xml).toContain('package="com.example&quot;/&gt;&lt;injected x=&quot;1"');
  });
});
