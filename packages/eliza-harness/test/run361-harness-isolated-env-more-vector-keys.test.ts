import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-more-vector-keys", () => {
  test("harness-isolated-env-more-vector-keys", () => {
    for (const k of ["MILVUS_TOKEN", "VESPA_API_KEY", "MARQO_API_KEY", "LANCEDB_API_KEY", "ACTIVELOOP_TOKEN"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["MILVUS_TOKEN", "VESPA_API_KEY", "MARQO_API_KEY", "LANCEDB_API_KEY", "ACTIVELOOP_TOKEN"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["MILVUS_TOKEN", "VESPA_API_KEY", "MARQO_API_KEY", "LANCEDB_API_KEY", "ACTIVELOOP_TOKEN"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
