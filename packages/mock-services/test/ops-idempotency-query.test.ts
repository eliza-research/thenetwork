import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { startMockServices } from "../src/index.ts";

describe("ops idempotency query parameters", () => {
  it("conflicts instead of replaying a draft when the key is reused with ?confirm=1", async () => {
    const mock = await startMockServices({ seed: 1558 });
    try {
      const post = (query: string) =>
        fetch(`${mock.url}/ops/printful/orders${query}`, {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": "query-key" },
          body: JSON.stringify({ external_id: "e1" }),
        });
      const first = await post("");
      assert.equal(first.status, 200);
      assert.equal(((await first.json()) as { result: { status: string } }).result.status, "draft");
      const replay = await post("");
      assert.equal(replay.status, 200);
      assert.equal(replay.headers.get("idempotent-replayed"), "true");
      await replay.text();
      const conflict = await post("?confirm=1");
      assert.equal(conflict.status, 409);
      await conflict.text();
    } finally {
      await mock.stop(true);
    }
  });
});
