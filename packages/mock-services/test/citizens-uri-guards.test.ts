import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Citizens control endpoints safe URI decoding", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("returns 400 invalid_encoding for malformed percent-encoding on citizen lookup and trigger", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    for (const [method, path] of [
      ["GET", "/__control/citizens/%E0%A4%A"],
      ["POST", "/__control/citizens/%E0%A4%A/trigger"],
      ["GET", "/_mock/citizens/%E0%A4%A"],
      ["POST", "/_mock/citizens/%E0%A4%A/trigger"],
    ] as const) {
      const res = await fetch(`${mock.url}${path}`, {
        method,
        ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "reply" }) } : {}),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, "invalid_encoding");
    }
  });
});
