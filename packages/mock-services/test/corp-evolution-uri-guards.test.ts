import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Corp evolution twin safe URI decoding", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("returns 400 INVALID_ENCODING for malformed percent-encoding across all parameterized routes", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    for (const [method, path] of [
      ["POST", "/mock/corp/evolution/proposals/%E0%A4%A/gates"],
      ["POST", "/mock/corp/evolution/proposals/%E0%A4%A/signoff"],
      ["POST", "/mock/corp/evolution/proposals/%E0%A4%A/merge"],
      ["GET", "/mock/corp/evolution/canaries/%E0%A4%A"],
      ["POST", "/mock/corp/evolution/canaries/%E0%A4%A/advance"],
      ["POST", "/mock/corp/evolution/canaries/%E0%A4%A/rollback"],
      ["POST", "/mock/corp/evolution/flywheel/keys/%E0%A4%A/shred"],
    ] as const) {
      const res = await fetch(`${mock.url}${path}`, {
        method,
        ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, "INVALID_ENCODING");
    }
  });
});
