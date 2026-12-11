import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("WDA screenshot device gate", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  it("refuses screenshots while the iOS twin is offline or needs CAPTCHA takeover", async () => {
    const mock = await startMockServices({ seed: 1928 });
    servers.push(mock);

    const created = (await (
      await fetch(`${mock.url}/wda/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capabilities: { bundleId: "com.apple.Preferences" } }),
      })
    ).json()) as { sessionId: string };
    const screenshotUrl = `${mock.url}/wda/session/${created.sessionId}/screenshot`;

    const onlineShot = await fetch(screenshotUrl);
    assert.equal(onlineShot.status, 200);
    const onlineBody = (await onlineShot.json()) as { value: string };
    const pngBytes = Buffer.from(onlineBody.value, "base64");
    assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const offlineTel = await fetch(`${mock.url}/_mock/devices/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serial: "IOS-TWIN-0001", online: false }),
    });
    assert.equal(offlineTel.status, 200);

    const offlineShot = await fetch(screenshotUrl);
    assert.equal(offlineShot.status, 503);
    const offlineBody = (await offlineShot.json()) as { error: string };
    assert.equal(offlineBody.error, "device_offline");

    const captchaTel = await fetch(`${mock.url}/_mock/devices/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serial: "IOS-TWIN-0001", online: true, captchaActive: true }),
    });
    assert.equal(captchaTel.status, 200);

    const captchaShot = await fetch(screenshotUrl);
    assert.equal(captchaShot.status, 403);
    const captchaBody = (await captchaShot.json()) as { status: string; challenge_required: boolean };
    assert.equal(captchaBody.status, "needs_takeover");
    assert.equal(captchaBody.challenge_required, true);

    const wdaState = (await (await fetch(`${mock.url}/_mock/state/wda`)).json()) as {
      actions: Array<{ kind: string }>;
    };
    assert.deepEqual(
      wdaState.actions.map((a) => a.kind),
      ["create_session", "screenshot"],
    );
  });
});
