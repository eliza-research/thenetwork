import { describe, expect, it } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corpRequest dot segments", () => {
  it("refuses a path that URL normalization would resolve outside the service prefix", async () => {
    const seen: string[] = [];
    const fetchImpl = ((input: string | URL | Request) => {
      seen.push(String(input));
      return Promise.resolve(Response.json({ ok: true }));
    }) as typeof fetch;
    const opts = { baseUrl: "http://127.0.0.1:4900/mock/corp/compute-pool", bearerToken: "corp-test-token", fetchImpl };

    for (const path of ["/batches/..", "/batches/.", "/batches/%2e%2e", "/batches/.%2e", "/../../admin", "/batches/../ledger"]) {
      await expect(corpRequest(opts, "GET", path)).rejects.toThrow(/base-relative/);
    }
    expect(seen).toEqual([]);

    await corpRequest(opts, "GET", "/batches/..hidden");
    await corpRequest(opts, "GET", "/batches?cursor=..");
    expect(seen).toEqual([
      "http://127.0.0.1:4900/mock/corp/compute-pool/batches/..hidden",
      "http://127.0.0.1:4900/mock/corp/compute-pool/batches?cursor=..",
    ]);
  });
});
