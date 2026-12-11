import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Corp compute pool twin safe URI decoding", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("returns 400 INVALID_ENCODING for malformed percent-encoding in batch routes", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    for (const [method, path] of [
      ["GET", "/mock/corp/compute-pool/batches/%E0%A4%A"],
      ["POST", "/mock/corp/compute-pool/batches/%E0%A4%A/verify"],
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
